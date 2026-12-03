import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MEDIA_PURGE_JOB } from '../src/constants/media.js';
import { PROMOTION_MAX_PULL_AGE_MS, PROMOTION_ERRORS } from '../src/constants/promotion.js';
import { PUBLISHING_JOBS } from '../src/constants/publishing.js';
import {
  readStagedMedia,
  toPromotionLine,
  type PromotionRecord,
} from '../src/content/promotion/format.js';
import { createJobHandlers } from '../src/jobs/handlers/index.js';
import { createWorker, type Worker } from '../src/jobs/worker.js';
import { createMediaJobHandlers } from '../src/media/jobs.js';
import {
  createDefinition,
  createRole,
  createTokenForRole,
  expectStatus,
  fieldIdOf,
  type GrantSpec,
  type ModelBody,
} from './helpers/content.js';
import type { TestApp } from './helpers/createTestApp.js';
import {
  assetRecordOf,
  BUNDLE_END,
  bundleHeader,
  createPullWorker,
  entryRecordOf,
  startFakeUpstream,
  UPSTREAM_TOKEN,
  type FakeUpstream,
} from './helpers/fakeUpstream.js';
import { createPng } from './helpers/media.js';
import { createPublishingTestApp, drainJobs, type FakeDns } from './helpers/publishing.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { silentLogger } from './helpers/silentLogger.js';
import { useTestDatabase } from './helpers/testDatabase.js';
import { waitFor } from './helpers/waitFor.js';

/**
 * Pulling from a compromised upstream (security review of plan promotion): whatever the upstream sends, all it
 * can do on this instance is create an open change set that a person reviews, and nobody here learns or
 * reaches more than their own grants allow. Each test names the attack it stops. The same file covers the
 * correctness review's plan rules (unique values, deleted and missing entries) against the same fake upstream.
 */
type PlanEntry = {
  entryId: string;
  status: string;
  reason: string | null;
  detail: string | null;
  targetPin: string;
  title: string | null;
  fields: Array<{ apiKey: string; before: unknown; after: unknown }>;
};
type Plan = {
  ok: boolean;
  conflicts: number;
  definitions: Array<{ id: string; before: unknown; after: unknown }>;
  entries: PlanEntry[];
  media: { conflicts: Array<{ assetId: string; reason: string }> };
  permissions: { refused: Array<{ kind: string; action: string }> };
};
type Promotion = {
  id: string;
  status: string;
  changeSetId: string | null;
  error: { code: string; message: string } | null;
  plan: unknown;
};

const ENV_TOKEN_VARIABLE = 'SHAPIO_UPSTREAM_TOKEN_HOSTILE_TEST';

describe('pulling from a hostile upstream', () => {
  const database = useTestDatabase();
  const mediaPath = mkdtempSync(join(tmpdir(), 'shapio-hostile-media-'));
  let testApp: TestApp & { dns: FakeDns };
  let admin: SchemaClient;
  let upstream: FakeUpstream;
  let worker: Worker;
  let page: ModelBody;
  let environmentId: string;
  const db = () => database.current.db;
  const field = (apiKey: string) => fieldIdOf(page, apiKey);

  const header = (setId: string) => bundleHeader(upstream, setId);
  const entryRecord = (id: string, data: Record<string, unknown> | null, options = {}) =>
    entryRecordOf(page.definition.id, id, data, options);
  const serve = (records: PromotionRecord[]) => {
    const setId = randomUUID();
    upstream.serve(setId, [header(setId), ...records, BUNDLE_END]);
    return setId;
  };

  const dryRun = (client: SchemaClient, changeSetId: string, overwrite?: unknown) =>
    client.post(`/api/admin/environments/${environmentId}/dry-run`, {
      changeSetId,
      ...(overwrite ? { overwrite } : {}),
    });
  const planOf = async (client: SchemaClient, changeSetId: string, overwrite?: unknown) =>
    expectStatus(await dryRun(client, changeSetId, overwrite), 200).json<Plan>();
  const startPull = async (client: SchemaClient, changeSetId: string, overwrite?: unknown) =>
    expectStatus(
      await client.post('/api/admin/promotions', {
        environmentId,
        changeSetId,
        ...(overwrite ? { overwrite } : {}),
      }),
      202,
    ).json<Promotion>();
  const getPromotion = async (id: string) =>
    expectStatus(await admin.get(`/api/admin/promotions/${id}`), 200).json<Promotion>();
  const drain = () => drainJobs(worker, db(), { types: [PUBLISHING_JOBS.changeSetPull] });
  const pull = async (client: SchemaClient, changeSetId: string, overwrite?: unknown) => {
    const started = await startPull(client, changeSetId, overwrite);
    await drain();
    return getPromotion(started.id);
  };
  const getSet = async (setId: string) =>
    expectStatus(await admin.get(`/api/admin/change-sets/${setId}`), 200).json<{
      id: string;
      version: number;
      status: string;
    }>();
  const ship = async (client: SchemaClient, setId: string) =>
    client.post(`/api/admin/change-sets/${setId}/ship`, {
      expectedVersion: (await getSet(setId)).version,
      acknowledgeBreaking: true,
      acknowledgeDestructive: true,
    });
  const createEntry = async (data: Record<string, unknown>, publish = true) => {
    const created = expectStatus(await admin.post('/api/admin/content/page', { data }), 201).json<{
      id: string;
    }>();
    if (publish) {
      expectStatus(await admin.post(`/api/admin/content/page/${created.id}/publish`, {}), 200);
    }
    return created.id;
  };
  const entryRow = (entryId: string) =>
    db().selectFrom('entries').select(['id', 'deleted_at']).where('id', '=', entryId).executeTakeFirst();
  const publishedHead = (entryId: string) =>
    db()
      .selectFrom('entry_heads')
      .select('data')
      .where('entry_id', '=', entryId)
      .where('state', '=', 'published')
      .executeTakeFirst();
  /** Every stored file whose path names the asset, under any prefix. */
  const filesOf = (assetId: string): string[] =>
    readdirSync(mediaPath, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => path.includes(assetId));
  /** A token whose role holds `changes.manage` (and `changes.ship` when asked) and these grants on `page`. */
  const clientWith = async (grants: Array<Omit<GrantSpec, 'modelId'>>, extra: GrantSpec[] = []) => {
    const roleId = await createRole(db(), 'admin', [
      { action: 'changes.manage' as GrantSpec['action'], modelId: null },
      ...extra,
      ...grants.map((grant) => ({ ...grant, modelId: page.definition.id })),
    ]);
    return schemaClient(testApp.app, await createTokenForRole(db(), roleId));
  };
  const stagedOf = async (setId: string) => {
    const row = await db()
      .selectFrom('change_sets')
      .select('promotion_media')
      .where('id', '=', setId)
      .executeTakeFirstOrThrow();
    return row.promotion_media === null ? null : readStagedMedia(row.promotion_media);
  };

  beforeAll(async () => {
    upstream = await startFakeUpstream();
    testApp = await createPublishingTestApp(database.current, {
      env: { MEDIA_PATH: mediaPath, PROMOTION_RATE_LIMIT_MAX: '1000' },
    });
    testApp.dns.set('public.test', '93.184.216.34');
    admin = schemaClient(testApp.app, await createRoleToken(db()));
    page = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'page',
      label: 'Page',
      fields: [
        { apiKey: 'title', label: 'Title', type: 'string', required: true },
        { apiKey: 'slug', label: 'Slug', type: 'string', unique: true },
        { apiKey: 'secret', label: 'Secret', type: 'string' },
        { apiKey: 'image', label: 'Image', type: 'media', settings: { allowedKinds: ['image'] } },
      ],
    });
    environmentId = expectStatus(
      await admin.post('/api/admin/environments', {
        name: 'Dev',
        url: upstream.url,
        upstreamSiteKey: 'main',
        token: UPSTREAM_TOKEN,
        allowPrivateNetwork: true,
      }),
      201,
    ).json<{ id: string }>().id;
    worker = createPullWorker(testApp);
  });

  afterAll(async () => {
    delete process.env[ENV_TOKEN_VARIABLE];
    await worker?.stop(500);
    await testApp?.app.close();
    await upstream?.close();
    rmSync(mediaPath, { recursive: true, force: true });
  });

  describe('media files (H1)', () => {
    it('stages a pulled file where nothing serves, lists or links it until a person ships the set', async () => {
      const png = await createPng(8, 8);
      const assetId = randomUUID();
      const entryId = randomUUID();
      upstream.file(assetId, { status: 200, body: png });
      const setId = serve([
        assetRecordOf(assetId, png),
        entryRecord(entryId, { [field('title')]: 'With image', [field('image')]: assetId }),
      ]);
      const pulled = await pull(admin, setId);
      expect(pulled).toMatchObject({ status: 'done', error: null });
      const arrived = pulled.changeSetId as string;

      const staged = await stagedOf(arrived);
      const key = staged?.assets[0]?.storageKey ?? '';
      // Under a private key this instance chose, never the upstream's public one.
      expect(key).toMatch(new RegExp(`^private/${assetId}/`));
      expect(await testApp.app.mediaStorage.active.exists(key)).toBe(true);
      expect(await testApp.app.mediaStorage.active.exists(`public/${assetId}/file.png`)).toBe(false);
      // No asset row: not listed, not readable, not servable under either prefix, and no entry links it yet.
      expect(await db().selectFrom('media_assets').select('id').where('id', '=', assetId).execute()).toEqual(
        [],
      );
      expect((await admin.get(`/api/admin/media/assets/${assetId}`)).statusCode).toBe(404);
      expect(JSON.stringify((await admin.get('/api/admin/media/assets')).json())).not.toContain(assetId);
      for (const served of [key, key.replace(/^private\//, 'public/')]) {
        expect((await testApp.app.inject({ method: 'GET', url: `/api/media/f/${served}` })).statusCode).toBe(
          404,
        );
      }
      expect(await entryRow(entryId)).toBeUndefined();

      expectStatus(await ship(admin, arrived), 200);
      const asset = await db()
        .selectFrom('media_assets')
        .select(['storage_key', 'mime_type', 'site_id'])
        .where('id', '=', assetId)
        .executeTakeFirstOrThrow();
      expect(asset).toMatchObject({ storage_key: key, mime_type: 'image/png' });
      expect(await stagedOf(arrived)).toBeNull();
    });

    it('refuses a file whose bytes are not the image type the upstream declared, and keeps nothing of it', async () => {
      const html = Buffer.from('<html><script>document.cookie</script></html>');
      const assetId = randomUUID();
      upstream.file(assetId, { status: 200, body: html });
      const setId = serve([assetRecordOf(assetId, html, { filename: 'cat.png', mimeType: 'image/png' })]);
      const pulled = await pull(admin, setId);
      expect(pulled).toMatchObject({
        status: 'failed',
        changeSetId: null,
        error: { code: 'UNSUPPORTED_MEDIA_TYPE' },
      });
      expect(filesOf(assetId)).toEqual([]);
    });

    it('reports a declared type this workspace does not accept as a conflict in the dry run', async () => {
      const html = Buffer.from('<html></html>');
      const assetId = randomUUID();
      upstream.file(assetId, { status: 200, body: html });
      const setId = serve([assetRecordOf(assetId, html, { filename: 'page.html', mimeType: 'text/html' })]);
      const plan = await planOf(admin, setId);
      expect(plan.ok).toBe(false);
      expect(plan.media.conflicts).toEqual([expect.objectContaining({ assetId, reason: 'typeNotAllowed' })]);
      expect(await pull(admin, setId)).toMatchObject({ status: 'refused', changeSetId: null });
      expect(filesOf(assetId)).toEqual([]);
    });

    it('refuses a file longer than the size the upstream declared', async () => {
      const png = await createPng(8, 8);
      const assetId = randomUUID();
      upstream.file(assetId, { status: 200, body: Buffer.concat([png, Buffer.alloc(4096)]) });
      const setId = serve([assetRecordOf(assetId, png)]);
      expect(await pull(admin, setId)).toMatchObject({ status: 'failed', changeSetId: null });
      expect(filesOf(assetId)).toEqual([]);
    });

    it('deletes the staged files when the arrived set is discarded', async () => {
      const png = await createPng(6, 6);
      const assetId = randomUUID();
      upstream.file(assetId, { status: 200, body: png });
      const setId = serve([assetRecordOf(assetId, png)]);
      const pulled = await pull(admin, setId);
      expect(pulled.status).toBe('done');
      expect(filesOf(assetId)).toHaveLength(1);
      expectStatus(
        await admin.post(`/api/admin/change-sets/${pulled.changeSetId as string}/discard`, {}),
        200,
      );
      // The discard queued their purge in its own transaction; the media worker deletes them.
      expect(await stagedOf(pulled.changeSetId as string)).toBeNull();
      const media = createWorker({
        db: db(),
        handlers: createJobHandlers(createMediaJobHandlers({ db: db(), storage: testApp.app.mediaStorage })),
        subscribers: [],
        workerId: `test-${randomUUID()}`,
        concurrency: 1,
        pollIntervalMs: 20,
        leaseMs: 10_000,
        log: silentLogger,
      });
      try {
        await drainJobs(media, db(), { types: [MEDIA_PURGE_JOB] });
      } finally {
        await media.stop(500);
      }
      expect(filesOf(assetId)).toEqual([]);
      expect(await db().selectFrom('media_assets').select('id').where('id', '=', assetId).execute()).toEqual(
        [],
      );
    });
  });

  describe('the read token (H2, M3)', () => {
    it('reads an environment token only from SHAPIO_UPSTREAM_TOKEN_* variables, never another secret of this instance', async () => {
      const refused = await admin.post('/api/admin/environments', {
        name: 'Oracle',
        url: upstream.url,
        upstreamSiteKey: 'main',
        token: '${ENV:SESSION_SECRET}',
        allowPrivateNetwork: true,
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({ error: { code: 'SECRET_ENV_NOT_ALLOWED' } });

      process.env[ENV_TOKEN_VARIABLE] = UPSTREAM_TOKEN;
      const created = expectStatus(
        await admin.post('/api/admin/environments', {
          name: 'From the environment',
          url: upstream.url,
          upstreamSiteKey: 'main',
          token: `\${ENV:${ENV_TOKEN_VARIABLE}}`,
          allowPrivateNetwork: true,
        }),
        201,
      ).json<{ id: string; secretEnvRef: string | null }>();
      expect(created.secretEnvRef).toBe(ENV_TOKEN_VARIABLE);
      const tested = expectStatus(
        await admin.post(`/api/admin/environments/${created.id}/test`, {}),
        200,
      ).json<{ checks: Array<{ name: string; ok: boolean }> }>();
      expect(tested.checks.find((check) => check.name === 'reach')?.ok).toBe(true);
      expectStatus(await admin.delete(`/api/admin/environments/${created.id}`), 204);
    });

    it('keeps upstream read tokens out of deployment secrets, so a deploy hook cannot send one elsewhere', async () => {
      const refused = await admin.post('/api/admin/deployments/connections', {
        name: 'Exfiltrate',
        provider: 'generic_webhook',
        settings: { url: `${upstream.url}/build` },
        secrets: { signingSecret: `\${ENV:${ENV_TOKEN_VARIABLE}}` },
        triggerPolicy: ['manual'],
        allowPrivateNetwork: true,
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({
        error: { code: 'SECRET_ENV_NOT_ALLOWED', details: { variable: ENV_TOKEN_VARIABLE } },
      });
    });

    it('asks for a new token when the URL or upstream workspace changes, so the old one is never sent to a new host', async () => {
      let current = expectStatus(
        await admin.post('/api/admin/environments', {
          name: 'Moving',
          url: upstream.url,
          upstreamSiteKey: 'main',
          token: 'old-token',
          allowPrivateNetwork: true,
        }),
        201,
      ).json<{ id: string; version: number }>();
      const patch = (payload: Record<string, unknown>) =>
        admin.request({
          method: 'PATCH',
          url: `/api/admin/environments/${current.id}`,
          payload: { ...payload, expectedVersion: current.version },
        });
      const elsewhere = 'http://127.0.0.1:9';
      for (const change of [{ url: elsewhere }, { upstreamSiteKey: 'other' }]) {
        const refused = await patch(change);
        expect(refused.statusCode).toBe(400);
        expect(refused.json()).toMatchObject({
          error: { code: 'INVALID_ENVIRONMENT', details: { field: 'token' } },
        });
      }
      // A rename keeps the token.
      current = expectStatus(await patch({ name: 'Moved' }), 200).json<{ id: string; version: number }>();
      expectStatus(await patch({ url: elsewhere, token: 'new-token' }), 200);
      const row = await db()
        .selectFrom('environments')
        .select(['secrets_encrypted', 'secret_env_refs'])
        .where('id', '=', current.id)
        .executeTakeFirstOrThrow();
      // The old secret is gone: only the new token is stored.
      expect(testApp.app.publishing.secrets.decryptJson(row.secrets_encrypted)).toEqual({
        token: 'new-token',
      });
      expectStatus(await admin.delete(`/api/admin/environments/${current.id}`), 204);
    });
  });

  describe('answers that are not what the export endpoints send (L1, L6, M4)', () => {
    it("never shows an upstream's own error text, unless it is in Shapio's error shape", async () => {
      const setId = randomUUID();
      upstream.intercept((path, _req, res) => {
        if (!path.startsWith(`/change-sets/${setId}/`)) {
          return false;
        }
        res.writeHead(500, { 'content-type': 'text/html' });
        res.end('<html>at /srv/app/db.js password=hunter2</html>');
        return true;
      });
      const raw = await dryRun(admin, setId);
      expect(raw.statusCode).toBe(502);
      expect(raw.body).not.toContain('hunter2');
      expect(raw.json()).toMatchObject({ error: { code: PROMOTION_ERRORS.upstreamFailed } });

      upstream.intercept((path, _req, res) => {
        if (!path.startsWith(`/change-sets/${setId}/`)) {
          return false;
        }
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'SNAPSHOT_GONE', message: 'The snapshot was pruned' } }));
        return true;
      });
      const shaped = await dryRun(admin, setId);
      expect(shaped.statusCode).toBe(502);
      expect(shaped.json<{ error: { message: string } }>().error.message).toContain(
        'The snapshot was pruned',
      );
      upstream.intercept(undefined);
    });

    it('refuses an upstream that runs another Shapio version before reading any bundle', async () => {
      const setId = serve([]);
      upstream.intercept((path, _req, res) => {
        if (path !== '/capabilities') {
          return false;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            shapioVersion: '99.0.0',
            workspace: { key: 'main', name: 'Main' },
            schemaVersion: 'up:1',
            snapshot: 3,
            exportOnly: true,
          }),
        );
        return true;
      });
      const before = upstream.seen.length;
      const refused = await dryRun(admin, setId);
      expect(refused.json()).toMatchObject({ error: { code: PROMOTION_ERRORS.versionMismatch } });
      expect(upstream.seen.slice(before).some((path) => path.endsWith('/bundle'))).toBe(false);
      upstream.intercept(undefined);
    });

    it('stops waiting for an upstream that keeps rate limiting once the pull would outlive its maximum age', async () => {
      const setId = randomUUID();
      upstream.intercept((path, _req, res) => {
        if (path !== `/change-sets/${setId}/bundle`) {
          return false;
        }
        res.writeHead(429, { 'retry-after': '60', 'content-type': 'application/json' });
        res.end('{"error":{"code":"RATE_LIMITED","message":"slow down"}}');
        return true;
      });
      const started = await startPull(admin, setId);
      await drain();
      // Rescheduled for when the upstream said, without spending an attempt.
      expect((await getPromotion(started.id)).status).not.toBe('failed');
      // A pull requested almost PROMOTION_MAX_PULL_AGE_MS ago: the next wait would take it past its age.
      await db()
        .updateTable('promotions')
        .set({ created_at: new Date(Date.now() - PROMOTION_MAX_PULL_AGE_MS + 30_000) })
        .where('id', '=', started.id)
        .execute();
      await db()
        .updateTable('jobs')
        .set({ run_at: new Date() })
        .where('type', '=', PUBLISHING_JOBS.changeSetPull)
        .where('status', '=', 'pending')
        .execute();
      await drain();
      expect(await getPromotion(started.id)).toMatchObject({
        status: 'failed',
        error: { code: PROMOTION_ERRORS.timedOut },
      });
      upstream.intercept(undefined);
    });

    it('aborts a bundle download that never ends when the pull is canceled, and frees the environment', async () => {
      const setId = randomUUID();
      let held: ServerResponse | undefined;
      upstream.intercept((path, _req, res) => {
        if (path !== `/change-sets/${setId}/bundle`) {
          return false;
        }
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(toPromotionLine(header(setId)));
        held = res;
        return true;
      });
      const started = await startPull(admin, setId);
      await worker.tick();
      await waitFor(async () => held !== undefined, { description: 'the bundle request' });
      expectStatus(await admin.post(`/api/admin/promotions/${started.id}/cancel`, {}), 200);
      // The run sees the cancel, drops the connection and ends.
      await waitFor(async () => worker.runningJobIds.size === 0, {
        timeoutMs: 10_000,
        description: 'the pull job to end',
      });
      await waitFor(async () => held?.destroyed === true || held?.writableEnded === true, {
        timeoutMs: 10_000,
        description: 'the upstream connection to close',
      });
      expect(await getPromotion(started.id)).toMatchObject({ status: 'canceled', changeSetId: null });
      // The environment takes another pull.
      const next = serve([]);
      expect((await pull(admin, next)).status).toBe('done');
      upstream.intercept(undefined);
    });

    it('runs one dry run per workspace at a time, so parallel requests cannot stack bundles in memory', async () => {
      const setId = randomUUID();
      let held: ServerResponse | undefined;
      upstream.intercept((path, _req, res) => {
        if (path !== `/change-sets/${setId}/bundle`) {
          return false;
        }
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        held = res;
        return true;
      });
      const first = dryRun(admin, setId);
      await waitFor(async () => held !== undefined, {
        description: 'the first dry run to reach the upstream',
      });
      const second = await dryRun(admin, setId);
      expect(second.statusCode).toBe(429);
      expect(second.json()).toMatchObject({ error: { code: 'PROMOTION_DRY_RUN_BUSY' } });
      held?.end([header(setId), BUNDLE_END].map(toPromotionLine).join(''));
      expect((await first).statusCode).toBe(200);
      upstream.intercept(undefined);
    });

    it('limits requests that call an upstream per admin or token (PROMOTION_RATE_LIMIT_MAX)', async () => {
      const limited = await createPublishingTestApp(database.current, {
        env: { MEDIA_PATH: mediaPath, PROMOTION_RATE_LIMIT_MAX: '2' },
      });
      try {
        const client = schemaClient(limited.app, await createRoleToken(db()));
        const call = () => client.post(`/api/admin/environments/${environmentId}/test`, {});
        expect((await call()).statusCode).toBe(200);
        expect((await call()).statusCode).toBe(200);
        const third = await call();
        expect(third.statusCode).toBe(429);
        expect(third.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
        // Another token has its own allowance.
        const other = schemaClient(limited.app, await createRoleToken(db()));
        expect((await other.post(`/api/admin/environments/${environmentId}/test`, {})).statusCode).toBe(200);
      } finally {
        await limited.app.close();
      }
    });
  });

  describe('what a pull keeps and shows (M1, H3)', () => {
    it('keeps no field values or definitions on the pull row', async () => {
      const entryId = randomUUID();
      const setId = serve([
        entryRecord(entryId, { [field('title')]: 'Quarterly numbers', [field('secret')]: 'hunter2' }),
      ]);
      const pulled = await pull(admin, setId);
      expect(pulled.status).toBe('done');
      const row = await db()
        .selectFrom('promotions')
        .select('plan')
        .where('id', '=', pulled.id)
        .executeTakeFirstOrThrow();
      const stored = JSON.stringify(row.plan);
      expect(stored).toContain(entryId);
      expect(stored).not.toContain('hunter2');
      expect(stored).not.toContain('Quarterly numbers');
      expect(JSON.stringify(pulled.plan)).not.toContain('hunter2');
      expectStatus(
        await admin.post(`/api/admin/change-sets/${pulled.changeSetId as string}/discard`, {}),
        200,
      );
    });

    it("hides an entry's title and fields from a reader whose grant does not cover that entry", async () => {
      const entryId = await createEntry({ title: 'Board minutes', secret: 'merger' });
      const head = await publishedHead(entryId);
      const reader = await clientWith([
        { action: 'read', condition: 'ownedByPrincipal' },
        { action: 'update' },
        { action: 'create' },
      ]);
      const fresh = randomUUID();
      const setId = serve([
        entryRecord(entryId, { ...head?.data, [field('secret')]: 'merger, signed' }),
        entryRecord(fresh, { [field('title')]: 'New page', [field('secret')]: 'launch date' }),
      ]);
      const plan = await planOf(reader, setId);
      expect(plan.permissions.refused).toEqual([]);
      for (const item of plan.entries) {
        expect(item).toMatchObject({ title: null, fields: [] });
      }
      // An owner-role admin sees both.
      const full = await planOf(admin, setId);
      expect(full.entries.map((item) => item.title).sort()).toEqual(['Board minutes', 'New page']);
    });

    it('shows a caller who lacks a right the pull needs the refusals, and no content at all', async () => {
      const entryId = randomUUID();
      const reader = await clientWith([{ action: 'read' }, { action: 'update', fieldIds: [field('title')] }]);
      const setId = serve([entryRecord(entryId, { [field('title')]: 'Draft memo', [field('secret')]: 'x' })]);
      const plan = await planOf(reader, setId);
      expect(plan.ok).toBe(false);
      expect(plan.permissions.refused.length).toBeGreaterThan(0);
      expect(plan.entries[0]).toMatchObject({ title: null, fields: [] });
      expect(plan.definitions.every((item) => item.before === null && item.after === null)).toBe(true);
    });

    it("hides a row-limited reader's view of entries they do not own in an ordinary change set's review", async () => {
      const entryId = await createEntry({ title: 'Salary bands', secret: 'numbers' }, false);
      const set = expectStatus(await admin.post('/api/admin/change-sets', { title: 'Ordinary' }), 201).json<{
        id: string;
      }>();
      expectStatus(
        await admin.post(`/api/admin/change-sets/${set.id}/items`, {
          modelKey: 'page',
          entryId,
          locale: 'en',
          action: 'publish',
        }),
        200,
      );
      const reader = await clientWith([{ action: 'read', condition: 'ownedByPrincipal' }]);
      const review = expectStatus(await reader.get(`/api/admin/change-sets/${set.id}/review`), 200).json<{
        entries: Array<{ entryId: string; title: string | null; fields: unknown[] }>;
      }>();
      expect(review.entries.find((item) => item.entryId === entryId)).toMatchObject({
        title: null,
        fields: [],
      });
      const detail = expectStatus(await reader.get(`/api/admin/change-sets/${set.id}`), 200).json<{
        items: Array<{ entryId?: string; title?: string | null }>;
      }>();
      expect(detail.items.find((item) => item.entryId === entryId)?.title ?? null).toBeNull();
      expect(JSON.stringify(detail)).not.toContain('Salary bands');
      expectStatus(await admin.post(`/api/admin/change-sets/${set.id}/discard`, {}), 200);
    });
  });

  describe('the ship (L5, unknown keys)', () => {
    it('refuses a shipper who may not create the entries a pulled set creates', async () => {
      const entryId = randomUUID();
      const setId = serve([entryRecord(entryId, { [field('title')]: 'Planted' })]);
      const pulled = await pull(admin, setId);
      expect(pulled.status).toBe('done');
      const shipper = await clientWith(
        [{ action: 'read' }, { action: 'update' }],
        [{ action: 'changes.ship' as GrantSpec['action'], modelId: null }],
      );
      const refused = await ship(shipper, pulled.changeSetId as string);
      // The ship fails as a whole (recorded on the set): no entry is created, nothing goes live.
      expect(refused.json()).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } });
      expect(await entryRow(entryId)).toBeUndefined();
      expectStatus(
        await admin.post(`/api/admin/change-sets/${pulled.changeSetId as string}/discard`, {}),
        200,
      );
    });

    it('drops keys the model does not have from pulled data before anything is stored at ship', async () => {
      const entryId = randomUUID();
      const setId = serve([
        entryRecord(entryId, {
          [field('title')]: 'Clean',
          planted: { role: 'owner' },
          [randomUUID()]: 'a field this model never had',
        }),
      ]);
      const pulled = await pull(admin, setId);
      expect(pulled.status).toBe('done');
      expectStatus(await ship(admin, pulled.changeSetId as string), 200);
      expect((await publishedHead(entryId))?.data).toEqual({ [field('title')]: 'Clean' });
    });
  });

  describe('plan rules (correctness review)', () => {
    it('reports a unique value a new entry takes from a published entry here, or from another entry of the bundle', async () => {
      await createEntry({ title: 'Taken', slug: 'about' });
      const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
      const setId = serve([
        entryRecord(first, { [field('title')]: 'New about', [field('slug')]: 'about' }),
        entryRecord(second, { [field('title')]: 'Contact', [field('slug')]: 'contact' }),
        entryRecord(third, { [field('title')]: 'Contact again', [field('slug')]: 'contact' }),
      ]);
      const plan = await planOf(admin, setId);
      const byId = new Map(plan.entries.map((item) => [item.entryId, item]));
      expect(byId.get(first)).toMatchObject({ status: 'conflict', reason: 'uniqueTaken' });
      expect(byId.get(second)).toMatchObject({ status: 'added', reason: null });
      expect(byId.get(third)).toMatchObject({ status: 'conflict', reason: 'uniqueTaken' });
      expect(byId.get(third)?.detail).toContain('another entry of this change set');
    });

    it('has nothing to do for an unpublish of an entry deleted here, and refuses a publish of one', async () => {
      const entryId = await createEntry({ title: 'Gone' }, false);
      expect((await admin.delete(`/api/admin/content/page/${entryId}`)).statusCode).toBeLessThan(300);
      expect((await entryRow(entryId))?.deleted_at).not.toBeNull();
      const unpublish = await planOf(admin, serve([entryRecord(entryId, null, { action: 'unpublish' })]));
      expect(unpublish.entries[0]).toMatchObject({ status: 'unchanged', reason: null });
      expect(unpublish.ok).toBe(true);
      const publish = await planOf(admin, serve([entryRecord(entryId, { [field('title')]: 'Back' })]));
      expect(publish.entries[0]).toMatchObject({ status: 'conflict', reason: 'deletedOnTarget' });
      expect(publish.entries[0]?.detail).toContain('duplicate it on the upstream');
    });

    it('reports an entry live upstream that does not exist here as missing, and creates it when overwritten', async () => {
      const entryId = randomUUID();
      const setId = serve([
        entryRecord(entryId, { [field('title')]: 'Lost' }, { expectedHash: `sha256:${'c'.repeat(64)}` }),
      ]);
      const plan = await planOf(admin, setId);
      expect(plan.entries[0]).toMatchObject({ status: 'conflict', reason: 'missingOnTarget' });
      const overwrite = [{ entryId, locale: 'en', targetPin: plan.entries[0]?.targetPin }];
      expect((await planOf(admin, setId, overwrite)).ok).toBe(true);
      const pulled = await pull(admin, setId, overwrite);
      expect(pulled.status).toBe('done');
      expectStatus(await ship(admin, pulled.changeSetId as string), 200);
      expect((await publishedHead(entryId))?.data).toMatchObject({ [field('title')]: 'Lost' });
    });
  });
});
