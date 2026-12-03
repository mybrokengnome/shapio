import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MEDIA_PROCESS_JOB, MEDIA_PURGE_JOB, MEDIA_RELOCATE_JOB } from '../src/constants/media.js';
import {
  PROMOTION_DRY_RUN_MAX_CONCURRENT,
  PROMOTION_DRY_RUN_RETRY_AFTER_SECONDS,
  PROMOTION_MAX_PULL_AGE_MS,
  PROMOTION_ERRORS,
} from '../src/constants/promotion.js';
import { PUBLISHING_JOBS } from '../src/constants/publishing.js';
import { SITE_HEADER } from '../src/constants/sites.js';
import { readStagedMedia, toPromotionLine, type PromotionRecord } from '../src/content/promotion/format.js';
import { createJobHandlers } from '../src/jobs/handlers/index.js';
import { createWorker, type Worker } from '../src/jobs/worker.js';
import { bucketContentDisposition } from '../src/media/contentDisposition.js';
import { createMediaJobHandlers } from '../src/media/jobs.js';
import type { MediaStorage, StorageAdapter } from '../src/media/types.js';
import { createAdmin, login } from './helpers/adminIdentity.js';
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
  upstreamEntryId?: string;
  reason: string | null;
  detail: string | null;
  targetPin: string | null;
  title: string | null;
  fields: Array<{ apiKey: string; before: unknown; after: unknown }>;
};
type Plan = {
  ok: boolean;
  upstream?: { changeSet: { id: string } };
  alreadyPulled?: { changeSetId: string; status: string } | null;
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
  nothingToChange?: boolean;
  error: { code: string; message: string } | null;
  plan: unknown;
};

const ENV_TOKEN_VARIABLE = 'SHAPIO_UPSTREAM_TOKEN_HOSTILE_TEST';
const ENV_URL_VARIABLE = 'SHAPIO_UPSTREAM_URL_HOSTILE_TEST';
const ENV_WORKSPACE_VARIABLE = 'SHAPIO_UPSTREAM_WORKSPACE_HOSTILE_TEST';
/** The key of the workspace these tests work in (the built-in one). */
const LOCAL_WORKSPACE = 'default';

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
    delete process.env[ENV_URL_VARIABLE];
    delete process.env[ENV_WORKSPACE_VARIABLE];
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

    it('writes a shipped public file under public/ with its sniffed type, as an upload is (S3 serves it inline)', async () => {
      const png = await createPng(7, 7);
      const assetId = randomUUID();
      upstream.file(assetId, { status: 200, body: png });
      const setId = serve([
        assetRecordOf(assetId, png, { filename: 'photo.png' }),
        entryRecord(randomUUID(), { [field('title')]: 'Photo', [field('image')]: assetId }),
      ]);
      const pulled = await pull(admin, setId);
      expect(pulled.status).toBe('done');
      const staged = (await stagedOf(pulled.changeSetId as string))?.assets[0];
      expect(staged?.storageKey).toMatch(/^private\//);
      expectStatus(await ship(admin, pulled.changeSetId as string), 200);

      // Every write the media jobs make, as the S3 adapter would receive it.
      const puts: Array<{ key: string; contentType: string }> = [];
      const base = testApp.app.mediaStorage;
      const recording = (adapter: StorageAdapter): StorageAdapter => ({
        ...adapter,
        put: (key, body, options) => {
          puts.push({ key, contentType: options.contentType });
          return adapter.put(key, body, options);
        },
      });
      const storage: MediaStorage = {
        active: recording(base.active),
        get: (driver) => recording(base.get(driver)),
        has: (driver) => base.has(driver),
      };
      const media = createWorker({
        db: db(),
        handlers: createJobHandlers(createMediaJobHandlers({ db: db(), storage })),
        subscribers: [],
        workerId: `test-${randomUUID()}`,
        concurrency: 1,
        pollIntervalMs: 20,
        leaseMs: 10_000,
        log: silentLogger,
      });
      try {
        await drainJobs(media, db(), { types: [MEDIA_PROCESS_JOB, MEDIA_RELOCATE_JOB] });
      } finally {
        await media.stop(500);
      }
      const asset = await db()
        .selectFrom('media_assets')
        .select(['storage_key', 'mime_type'])
        .where('id', '=', assetId)
        .executeTakeFirstOrThrow();
      expect(asset.storage_key).toBe((staged?.storageKey ?? '').replace(/^private\//, 'public/'));
      expect(puts.find((put) => put.key === asset.storage_key)).toEqual({
        key: asset.storage_key,
        contentType: 'image/png',
      });
      // The S3 adapter stores an image with no attachment disposition: a browser shows it.
      expect(bucketContentDisposition('image/png')).toBeUndefined();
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
      process.env[ENV_URL_VARIABLE] = upstream.url;
      process.env[ENV_WORKSPACE_VARIABLE] = LOCAL_WORKSPACE;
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
      expect(shaped.json<{ error: { message: string } }>().error.message).toBe(
        'The upstream answered with an error (status 500)',
      );
      expect(shaped.body).not.toContain('pruned');
      expect(shaped.body).not.toContain('SNAPSHOT_GONE');

      // A known code gets this instance's own text, never the upstream's message (security review L1).
      upstream.intercept((path, _req, res) => {
        if (path !== '/capabilities') {
          return false;
        }
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'db_password=hunter2' } }));
        return true;
      });
      const tested = expectStatus(await admin.post(`/api/admin/environments/${environmentId}/test`, {}), 200);
      expect(tested.body).not.toContain('hunter2');
      expect(tested.json()).toMatchObject({
        ok: false,
        checks: [{ name: 'workspace', ok: false, code: PROMOTION_ERRORS.upstreamFailed }],
      });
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
      // A row condition on read is not full read: the reader may not pull, and the plan says nothing per entry.
      expect(plan.permissions.refused).toEqual([expect.objectContaining({ kind: 'model', action: 'read' })]);
      for (const item of plan.entries) {
        expect(item).toMatchObject({ status: 'restricted', title: null, fields: [], targetPin: null });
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
  describe('second security review (N1 to N4, L1, staged files)', () => {
    it('sends a token variable only to the URL the operator bound it to, and never says what that URL is (N1)', async () => {
      const tokenVariable = 'SHAPIO_UPSTREAM_TOKEN_N1_TEST';
      const urlVariable = 'SHAPIO_UPSTREAM_URL_N1_TEST';
      const workspaceVariable = 'SHAPIO_UPSTREAM_WORKSPACE_N1_TEST';
      process.env[tokenVariable] = UPSTREAM_TOKEN;
      process.env[workspaceVariable] = LOCAL_WORKSPACE;
      const manager = schemaClient(
        testApp.app,
        await createTokenForRole(
          db(),
          await createRole(db(), 'admin', [
            { action: 'deployments.manage' as GrantSpec['action'], modelId: null },
            { action: 'changes.manage' as GrantSpec['action'], modelId: null },
          ]),
        ),
      );
      let tokenSent = false;
      upstream.intercept((_path, req) => {
        tokenSent ||= req.headers.authorization === `Bearer ${UPSTREAM_TOKEN}`;
        return false;
      });
      const create = (url: string, name: string) =>
        manager.post('/api/admin/environments', {
          name,
          url,
          upstreamSiteKey: 'main',
          token: `\${ENV:${tokenVariable}}`,
          allowPrivateNetwork: true,
        });
      try {
        // No binding: refused, whatever the URL (the attacker's own server here).
        const unbound = await create('http://127.0.0.1:9', 'Attacker');
        expect(unbound.statusCode).toBe(400);
        expect(unbound.json()).toMatchObject({ error: { code: 'SECRET_ENV_NOT_ALLOWED' } });
        // Bound elsewhere: the same refusal, word for word, without the bound URL.
        process.env[urlVariable] = 'https://staging.example.test';
        const elsewhere = await create('http://127.0.0.1:9', 'Attacker');
        expect(elsewhere.statusCode).toBe(400);
        expect(elsewhere.json<{ error: { message: string } }>().error.message).toBe(
          unbound.json<{ error: { message: string } }>().error.message,
        );
        expect(elsewhere.body).not.toContain('staging.example.test');
        expect(tokenSent).toBe(false);

        // Bound to this URL (compared after normalization): saved, tested and used.
        process.env[urlVariable] = `${upstream.url.toUpperCase().replace('HTTP://', 'http://')}/`;
        const created = expectStatus(await create(upstream.url, 'Bound'), 201).json<{ id: string }>();
        const passed = expectStatus(
          await manager.post(`/api/admin/environments/${created.id}/test`, {}),
          200,
        ).json<{ ok: boolean }>();
        expect(passed.ok).toBe(true);
        expect(tokenSent).toBe(true);

        // The operator moves the binding: the next use is refused before anything is sent.
        process.env[urlVariable] = 'https://staging.example.test';
        tokenSent = false;
        const moved = expectStatus(
          await manager.post(`/api/admin/environments/${created.id}/test`, {}),
          200,
        ).json<{ ok: boolean; checks: Array<{ code: string | null }> }>();
        expect(moved.ok).toBe(false);
        expect(moved.checks[0]?.code).toBe('SECRET_ENV_NOT_ALLOWED');
        expect(tokenSent).toBe(false);
        expectStatus(await admin.delete(`/api/admin/environments/${created.id}`), 204);
      } finally {
        upstream.intercept(undefined);
        delete process.env[tokenVariable];
        delete process.env[urlVariable];
        delete process.env[workspaceVariable];
      }
    });

    it('refuses a bundle with two records for the same entry, locale or definition (N2)', async () => {
      const entryId = randomUUID();
      const twice = serve([
        entryRecord(entryId, { [field('title')]: 'guess one' }, { expectedHash: `sha256:${'a'.repeat(64)}` }),
        entryRecord(entryId, { [field('title')]: 'guess two' }, { expectedHash: `sha256:${'b'.repeat(64)}` }),
      ]);
      const refused = await dryRun(admin, twice);
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({ error: { code: PROMOTION_ERRORS.bundleInvalid } });

      const record = entryRecord(randomUUID(), { [field('title')]: 'x' }) as PromotionRecord & {
        locales: unknown[];
      };
      const sameLocale = serve([
        { ...record, locales: [record.locales[0], record.locales[0]] } as PromotionRecord,
      ]);
      expect((await dryRun(admin, sameLocale)).json()).toMatchObject({
        error: { code: PROMOTION_ERRORS.bundleInvalid },
      });
    });

    it('tells a reader who may not read every field nothing that depends on the content or existence of an entry (N2)', async () => {
      const existing = await createEntry({ title: 'Payroll', secret: 'salary 100' });
      const reader = await clientWith([
        { action: 'read', fieldIds: [field('title')] },
        { action: 'update' },
        { action: 'create' },
      ]);
      const guess = { [field('title')]: 'Payroll', [field('secret')]: 'salary 100' };
      const wrongGuess = `sha256:${'a'.repeat(64)}`;
      const onExisting = serve([entryRecord(existing, guess, { expectedHash: wrongGuess })]);
      const absentId = randomUUID();
      const onAbsent = serve([entryRecord(absentId, guess, { expectedHash: wrongGuess })]);
      // The owner sees the difference (changed here, versus missing here)...
      expect((await planOf(admin, onExisting)).entries[0]?.reason).toBe('changedOnTarget');
      expect((await planOf(admin, onAbsent)).entries[0]?.reason).toBe('missingOnTarget');
      // ...the restricted reader gets one opaque answer for both.
      const strip = (plan: Plan) =>
        plan.entries.map(({ entryId: _entryId, upstreamEntryId: _upstream, ...rest }) => rest);
      const seenExisting = await planOf(reader, onExisting);
      const seenAbsent = await planOf(reader, onAbsent);
      expect(strip(seenExisting)).toEqual(strip(seenAbsent));
      expect(seenExisting.entries[0]).toMatchObject({
        status: 'restricted',
        reason: null,
        detail: null,
        title: null,
        targetPin: null,
        fields: [],
      });
      expect(seenExisting.ok).toBe(false);
      expect(seenExisting.permissions.refused).toEqual([
        expect.objectContaining({ kind: 'model', action: 'read' }),
      ]);
      // Nor can they pull it: the pull is refused and what it keeps names no reason.
      const pulled = await pull(reader, onExisting);
      expect(pulled).toMatchObject({ status: 'refused', changeSetId: null });
      expect(JSON.stringify(pulled.plan)).not.toMatch(/changedOnTarget|missingOnTarget/);
    });

    it('keeps per item only IDs and status on the pull, and shows each reader only what they may read in full (N2)', async () => {
      const entryId = randomUUID();
      const setId = serve([entryRecord(entryId, { [field('title')]: 'Shown to some' })]);
      const pulled = await pull(admin, setId);
      expect(pulled.status).toBe('done');
      expect(pulled.plan).toMatchObject({
        entries: [{ entryId, modelId: page.definition.id, locale: 'en', action: 'publish', status: 'added' }],
        restrictedEntries: 0,
      });
      expect(JSON.stringify(pulled.plan)).not.toContain('"reason"');
      const reader = await clientWith([{ action: 'read', fieldIds: [field('title')] }]);
      const seen = expectStatus(
        await reader.get(`/api/admin/promotions/${pulled.id}`),
        200,
      ).json<Promotion>();
      expect(seen.plan).toMatchObject({ entries: [], restrictedEntries: 1 });
      expectStatus(
        await admin.post(`/api/admin/change-sets/${pulled.changeSetId as string}/discard`, {}),
        200,
      );
    });

    it('names in a ship refusal only entries the shipper may read, and never a content hash (N3)', async () => {
      const entryId = await createEntry({ title: 'Guarded', secret: 'v1' });
      const setId = serve([
        entryRecord(
          entryId,
          { [field('title')]: 'Guarded, upstream' },
          { expectedHash: `sha256:${'d'.repeat(64)}` },
        ),
      ]);
      const plan = await planOf(admin, setId);
      const overwrite = [{ entryId, locale: 'en', targetPin: plan.entries[0]?.targetPin }];
      const pulled = await pull(admin, setId, overwrite);
      expect(pulled.status).toBe('done');
      // The entry moves here after the pull: the ship's guard stops.
      const current = expectStatus(
        await admin.get(`/api/admin/content/page/${entryId}?locale=en`),
        200,
      ).json<{
        version: number;
      }>();
      expectStatus(
        await admin.put(`/api/admin/content/page/${entryId}`, {
          locale: 'en',
          expectedVersion: current.version,
          data: { title: 'Guarded', secret: 'v2' },
        }),
        200,
      );
      expectStatus(await admin.post(`/api/admin/content/page/${entryId}/publish`, {}), 200);

      const restricted = await clientWith(
        [
          { action: 'read', fieldIds: [field('title')] },
          { action: 'update' },
          { action: 'create' },
          { action: 'publish' },
        ],
        [
          { action: 'changes.ship' as GrantSpec['action'], modelId: null },
          { action: 'media.write' as GrantSpec['action'], modelId: null },
        ],
      );
      const hidden = await ship(restricted, pulled.changeSetId as string);
      // The set's own provenance carries the bundle's digest; the error carries no hash of content here.
      expect(JSON.stringify(hidden.json<{ error: unknown }>().error)).not.toMatch(/sha256|Hash/);
      expect(JSON.stringify(hidden.json<{ error: unknown }>().error)).not.toContain(entryId);
      expect(hidden.json()).toMatchObject({
        error: { code: PROMOTION_ERRORS.targetMoved, details: { cause: { items: [], hidden: 1 } } },
      });
      // Nor the set item of that entry (L-A): `ref` names only an item the shipper may read in full.
      const itemIds = (
        await db()
          .selectFrom('change_set_items')
          .select('id')
          .where('change_set_id', '=', pulled.changeSetId as string)
          .execute()
      ).map((item) => item.id);
      expect(itemIds).toHaveLength(1);
      expect(hidden.json<{ error: { details: object } }>().error.details).not.toHaveProperty('ref');
      expect(hidden.body).not.toContain(itemIds[0]);

      const shown = await ship(admin, pulled.changeSetId as string);
      expect(JSON.stringify(shown.json<{ error: unknown }>().error)).not.toMatch(/sha256|Hash/);
      expect(shown.json()).toMatchObject({
        error: {
          code: PROMOTION_ERRORS.targetMoved,
          details: { ref: itemIds[0], cause: { items: [{ entryId, locale: 'en' }], hidden: 0 } },
        },
      });
      const stored = await db()
        .selectFrom('change_sets')
        .select('error')
        .where('id', '=', pulled.changeSetId as string)
        .executeTakeFirstOrThrow();
      expect(JSON.stringify(stored.error)).not.toMatch(/sha256|Hash/);
      const events = await db()
        .selectFrom('outbox_events')
        .select('payload')
        .where('aggregate_id', '=', pulled.changeSetId as string)
        .execute();
      expect(JSON.stringify(events)).not.toMatch(/sha256:/);
      expectStatus(
        await admin.post(`/api/admin/change-sets/${pulled.changeSetId as string}/discard`, {}),
        200,
      );
    });

    it('keeps an unreadable failed item out of the stored error, the audit row and the outbox event (L-A)', async () => {
      const entryId = await createEntry({ title: 'Scheduled', secret: 'v1' });
      const setId = serve([
        entryRecord(
          entryId,
          { [field('title')]: 'Scheduled, upstream' },
          { expectedHash: `sha256:${'e'.repeat(64)}` },
        ),
      ]);
      const plan = await planOf(admin, setId);
      const pulled = await pull(admin, setId, [
        { entryId, locale: 'en', targetPin: plan.entries[0]?.targetPin },
      ]);
      expect(pulled.status).toBe('done');
      const changeSetId = pulled.changeSetId as string;
      const current = expectStatus(
        await admin.get(`/api/admin/content/page/${entryId}?locale=en`),
        200,
      ).json<{ version: number }>();
      expectStatus(
        await admin.put(`/api/admin/content/page/${entryId}`, {
          locale: 'en',
          expectedVersion: current.version,
          data: { title: 'Scheduled', secret: 'v2' },
        }),
        200,
      );
      expectStatus(await admin.post(`/api/admin/content/page/${entryId}/publish`, {}), 200);
      const item = await db()
        .selectFrom('change_set_items')
        .select('id')
        .where('change_set_id', '=', changeSetId)
        .executeTakeFirstOrThrow();

      // Someone who may read only the title schedules it; the scheduled ship fails on the moved entry.
      const restricted = await clientWith(
        [{ action: 'read', fieldIds: [field('title')] }, { action: 'update' }, { action: 'publish' }],
        [{ action: 'changes.ship' as GrantSpec['action'], modelId: null }],
      );
      expectStatus(
        await restricted.post(`/api/admin/change-sets/${changeSetId}/schedule`, {
          // Already due by the database's clock too (a schedule may be up to a minute in the past).
          at: new Date(Date.now() - 30_000).toISOString(),
          expectedVersion: (await getSet(changeSetId)).version,
          acknowledgeBreaking: true,
          acknowledgeDestructive: true,
        }),
        200,
      );
      await drainJobs(worker, db(), { types: [PUBLISHING_JOBS.changeSetShip] });
      const failed = await db()
        .selectFrom('change_sets')
        .select(['status', 'error'])
        .where('id', '=', changeSetId)
        .executeTakeFirstOrThrow();
      expect(failed.status).toBe('failed');
      expect(JSON.stringify(failed.error)).toContain(PROMOTION_ERRORS.targetMoved);
      const audit = await db()
        .selectFrom('audit_events')
        .select('metadata')
        .where('target_id', '=', changeSetId)
        .execute();
      const events = await db()
        .selectFrom('outbox_events')
        .select('payload')
        .where('aggregate_id', '=', changeSetId)
        .execute();
      const itemRow = await db()
        .selectFrom('change_set_items')
        .select(['status', 'error'])
        .where('id', '=', item.id)
        .executeTakeFirstOrThrow();
      for (const written of [failed.error, audit, events]) {
        expect(JSON.stringify(written)).not.toContain(item.id);
        expect(JSON.stringify(written)).not.toContain(entryId);
      }
      expect(itemRow.status).not.toBe('failed');
      expectStatus(await admin.post(`/api/admin/change-sets/${changeSetId}/discard`, {}), 200);
    });

    it('stops a dry run at PROMOTION_DRY_RUN_TIMEOUT_MS, and one caller never blocks another (N4)', async () => {
      const limited = await createPublishingTestApp(database.current, {
        env: {
          MEDIA_PATH: mediaPath,
          PROMOTION_RATE_LIMIT_MAX: '1000',
          PROMOTION_DRY_RUN_TIMEOUT_MS: '5000',
        },
      });
      const stuck = randomUUID();
      upstream.intercept((path, _req, res) => {
        if (path !== `/change-sets/${stuck}/bundle`) {
          return false;
        }
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(toPromotionLine(header(stuck)));
        return true;
      });
      try {
        const slow = schemaClient(limited.app, await createRoleToken(db()));
        const other = schemaClient(limited.app, await createRoleToken(db()));
        const call = (client: SchemaClient, changeSetId: string) =>
          client.post(`/api/admin/environments/${environmentId}/dry-run`, { changeSetId });
        const first = call(slow, stuck);
        await waitFor(async () => upstream.seen.includes(`/change-sets/${stuck}/bundle`), {
          description: 'the slow dry run to reach the upstream',
        });
        // Another caller is not blocked; the same caller is.
        expect((await call(other, serve([]))).statusCode).toBe(200);
        expect((await call(slow, serve([]))).json()).toMatchObject({
          error: { code: 'PROMOTION_DRY_RUN_BUSY' },
        });
        const timedOut = await first;
        expect(timedOut.statusCode).toBe(504);
        expect(timedOut.json()).toMatchObject({ error: { code: 'PROMOTION_DRY_RUN_TIMEOUT' } });
        // Its slot is free again once the stopped work ended.
        await waitFor(async () => (await call(slow, serve([]))).statusCode === 200, {
          description: 'the slow caller to dry-run again',
        });
      } finally {
        upstream.intercept(undefined);
        await limited.app.close();
      }
    });

    it('answers an upstream rate limit on a dry run as 429 PROMOTION_UPSTREAM_BUSY with when to retry', async () => {
      const setId = randomUUID();
      upstream.intercept((path, _req, res) => {
        if (path !== `/change-sets/${setId}/bundle`) {
          return false;
        }
        res.writeHead(429, { 'retry-after': '17', 'content-type': 'application/json' });
        res.end('{"error":{"code":"RATE_LIMITED","message":"slow down, secret=hunter2"}}');
        return true;
      });
      try {
        const busy = await dryRun(admin, setId);
        expect(busy.statusCode).toBe(429);
        expect(busy.headers['retry-after']).toBe('17');
        expect(busy.json()).toMatchObject({
          error: { code: PROMOTION_ERRORS.upstreamBusy, details: { status: 429, retryAfter: 17 } },
        });
        expect(busy.body).not.toContain('hunter2');
      } finally {
        upstream.intercept(undefined);
      }
    });

    it('caps the staged media bytes of a workspace before downloading, shows them on the set, and frees them on discard', async () => {
      const limited = await createPublishingTestApp(database.current, {
        env: {
          MEDIA_PATH: mediaPath,
          PROMOTION_RATE_LIMIT_MAX: '1000',
          PROMOTION_STAGED_MAX_BYTES: String(1024 * 1024),
        },
      });
      const limitedWorker = createPullWorker(limited);
      const client = schemaClient(limited.app, await createRoleToken(db()));
      const pullHere = async (changeSetId: string) => {
        const started = expectStatus(
          await client.post('/api/admin/promotions', { environmentId, changeSetId }),
          202,
        ).json<Promotion>();
        await drainJobs(limitedWorker, db(), { types: [PUBLISHING_JOBS.changeSetPull] });
        return expectStatus(await client.get(`/api/admin/promotions/${started.id}`), 200).json<Promotion>();
      };
      const text = (fill: string) => Buffer.from(fill.repeat(700_000));
      const textSet = (body: Buffer) => {
        const assetId = randomUUID();
        upstream.file(assetId, { status: 200, body });
        return {
          assetId,
          setId: serve([assetRecordOf(assetId, body, { filename: 'notes.txt', mimeType: 'text/plain' })]),
        };
      };
      try {
        const one = textSet(text('a'));
        const first = await pullHere(one.setId);
        expect(first.status).toBe('done');
        const arrived = expectStatus(
          await client.get(`/api/admin/change-sets/${first.changeSetId as string}`),
          200,
        ).json<{ stagedMediaBytes: number | null }>();
        expect(arrived.stagedMediaBytes).toBe(700_000);

        const two = textSet(text('b'));
        const refused = await pullHere(two.setId);
        expect(refused).toMatchObject({
          status: 'failed',
          changeSetId: null,
          error: { code: PROMOTION_ERRORS.stagedLimit },
        });
        // Refused before its file was downloaded.
        expect(upstream.seen.some((path) => path.endsWith(`/media/${two.assetId}`))).toBe(false);

        expectStatus(
          await client.post(`/api/admin/change-sets/${first.changeSetId as string}/discard`, {}),
          200,
        );
        const again = await pullHere(two.setId);
        expect(again.status).toBe('done');
        expectStatus(
          await client.post(`/api/admin/change-sets/${again.changeSetId as string}/discard`, {}),
          200,
        );
      } finally {
        await limitedWorker.stop(500);
        await limited.app.close();
      }
    });
  });

  describe('found in real runs', () => {
    it('reports a token from a server variable readable after SESSION_SECRET changes, and a stored one not', async () => {
      const tokenVariable = 'SHAPIO_UPSTREAM_TOKEN_ROTATE_TEST';
      const urlVariable = 'SHAPIO_UPSTREAM_URL_ROTATE_TEST';
      const workspaceVariable = 'SHAPIO_UPSTREAM_WORKSPACE_ROTATE_TEST';
      process.env[tokenVariable] = UPSTREAM_TOKEN;
      process.env[urlVariable] = upstream.url;
      process.env[workspaceVariable] = LOCAL_WORKSPACE;
      const rotated = await createPublishingTestApp(database.current, {
        env: { MEDIA_PATH: mediaPath, PROMOTION_RATE_LIMIT_MAX: '1000', SESSION_SECRET: 'r'.repeat(48) },
      });
      try {
        const create = async (name: string, token: string) =>
          expectStatus(
            await admin.post('/api/admin/environments', {
              name,
              url: upstream.url,
              upstreamSiteKey: 'main',
              token,
              allowPrivateNetwork: true,
            }),
            201,
          ).json<{ id: string }>().id;
        const fromVariable = await create('From a variable', `\${ENV:${tokenVariable}}`);
        const stored = await create('Stored', UPSTREAM_TOKEN);
        const other = schemaClient(rotated.app, await createRoleToken(db()));
        const viewOf = async (id: string) =>
          expectStatus(await other.get(`/api/admin/environments/${id}`), 200).json<{
            secretUnreadable: boolean;
          }>();
        expect((await viewOf(fromVariable)).secretUnreadable).toBe(false);
        expect((await viewOf(stored)).secretUnreadable).toBe(true);
        // Unreadable when either binding goes or names another workspace.
        process.env[workspaceVariable] = 'elsewhere';
        expect((await viewOf(fromVariable)).secretUnreadable).toBe(true);
        process.env[workspaceVariable] = LOCAL_WORKSPACE;
        expect((await viewOf(fromVariable)).secretUnreadable).toBe(false);
        delete process.env[urlVariable];
        expect((await viewOf(fromVariable)).secretUnreadable).toBe(true);
        expectStatus(await admin.delete(`/api/admin/environments/${fromVariable}`), 204);
        expectStatus(await admin.delete(`/api/admin/environments/${stored}`), 204);
      } finally {
        delete process.env[tokenVariable];
        delete process.env[urlVariable];
        delete process.env[workspaceVariable];
        await rotated.app.close();
      }
    });

    it('says in the dry run that a set was already pulled, with the set holding it', async () => {
      const setId = serve([entryRecord(randomUUID(), { [field('title')]: 'Pulled once' })]);
      expect(await planOf(admin, setId)).toMatchObject({ ok: true, alreadyPulled: null });
      const pulled = await pull(admin, setId);
      expect(pulled.status).toBe('done');
      expect(await planOf(admin, setId)).toMatchObject({
        ok: false,
        alreadyPulled: { changeSetId: pulled.changeSetId, status: 'open' },
      });
      expectStatus(
        await admin.post(`/api/admin/change-sets/${pulled.changeSetId as string}/discard`, {}),
        200,
      );
      expect(await planOf(admin, setId)).toMatchObject({ alreadyPulled: null });
    });

    it('presents nothing to resolve in the dry run of a set already pulled and shipped', async () => {
      const setId = serve([entryRecord(randomUUID(), { [field('title')]: 'Shipped once' })]);
      const pulled = await pull(admin, setId);
      expectStatus(await ship(admin, pulled.changeSetId as string), 200);
      // Compared now, the shipped entry would read as changed here; the set already holds it, so no items.
      const plan = await planOf(admin, setId);
      expect(plan).toMatchObject({
        ok: false,
        conflicts: 0,
        definitions: [],
        entries: [],
        media: { files: [], folders: 0, conflicts: [] },
        permissions: { refused: [] },
        alreadyPulled: { changeSetId: pulled.changeSetId, status: 'shipped' },
      });
      expect(plan).toMatchObject({ upstream: { changeSet: { id: setId } } });
    });
  });

  describe('plan rules (correctness review, second pass)', () => {
    it('creates no set when every item has nothing to change here, and a later pull is not blocked', async () => {
      const entryId = await createEntry({ title: 'Already gone' }, false);
      expect((await admin.delete(`/api/admin/content/page/${entryId}`)).statusCode).toBeLessThan(300);
      const setId = serve([entryRecord(entryId, null, { action: 'unpublish' })]);
      const first = await pull(admin, setId);
      expect(first).toMatchObject({ status: 'done', changeSetId: null, nothingToChange: true, error: null });
      const second = await pull(admin, setId);
      expect(second).toMatchObject({ status: 'done', changeSetId: null, nothingToChange: true });
    });

    it('lets a later set through with overwrite after an earlier one was refused, and says what to do (correctness 3)', async () => {
      const deleted = await createEntry({ title: 'Deleted here' }, false);
      expect((await admin.delete(`/api/admin/content/page/${deleted}`)).statusCode).toBeLessThan(300);
      const kept = await createEntry({ title: 'G here' });
      const earlier = serve([
        entryRecord(deleted, { [field('title')]: 'Back' }),
        entryRecord(
          kept,
          { [field('title')]: 'G, first upstream edit' },
          { expectedHash: `sha256:${'e'.repeat(64)}` },
        ),
      ]);
      const refused = await pull(admin, earlier);
      expect(refused).toMatchObject({ status: 'refused', changeSetId: null });
      expect(refused.error?.message).toContain('Run the dry run');
      const reasons = await planOf(admin, earlier);
      expect(reasons.entries.find((item) => item.entryId === deleted)?.detail).toContain(
        'duplicate it on the upstream',
      );

      // The later set expects G as the earlier set left it upstream: G here differs.
      const later = serve([
        entryRecord(
          kept,
          { [field('title')]: 'G, second upstream edit' },
          { expectedHash: `sha256:${'f'.repeat(64)}` },
        ),
      ]);
      const plan = await planOf(admin, later);
      expect(plan.entries[0]).toMatchObject({ status: 'conflict', reason: 'changedOnTarget' });
      expect(plan.entries[0]?.detail).toContain('choose overwrite');
      const overwrite = [{ entryId: kept, locale: 'en', targetPin: plan.entries[0]?.targetPin }];
      const pulled = await pull(admin, later, overwrite);
      expect(pulled.status).toBe('done');
      expectStatus(await ship(admin, pulled.changeSetId as string), 200);
      expect((await publishedHead(kept))?.data).toMatchObject({
        [field('title')]: 'G, second upstream edit',
      });
    });

    it('names an overwrite whose pin is out of date and asks for the dry run again (pins rotate with the signing secret)', async () => {
      const entryId = await createEntry({ title: 'Pinned' });
      const setId = serve([
        entryRecord(
          entryId,
          { [field('title')]: 'Pinned, upstream' },
          { expectedHash: `sha256:${'9'.repeat(64)}` },
        ),
      ]);
      const stale = [{ entryId, locale: 'en', targetPin: `pin:${'0'.repeat(64)}` }];
      const plan = await planOf(admin, setId, stale);
      expect(plan.entries[0]).toMatchObject({ status: 'conflict', reason: 'staleOverwrite' });
      expect(plan.entries[0]?.detail).toContain('run the dry run again');
      const refused = await pull(admin, setId, stale);
      expect(refused).toMatchObject({ status: 'refused' });
      expect(refused.error?.message).toContain('Run the dry run again');
    });
  });
  describe('third security review (M1, L-A, L-C)', () => {
    it('lets only the workspace the operator named use a token variable, even with the bound URL (M1)', async () => {
      const tokenVariable = 'SHAPIO_UPSTREAM_TOKEN_MAIN_PROD';
      const urlVariable = 'SHAPIO_UPSTREAM_URL_MAIN_PROD';
      const workspaceVariable = 'SHAPIO_UPSTREAM_WORKSPACE_MAIN_PROD';
      process.env[tokenVariable] = UPSTREAM_TOKEN;
      process.env[urlVariable] = upstream.url;
      const otherId = expectStatus(
        await admin.post('/api/admin/sites', { key: 'other', name: 'Other' }),
        201,
      ).json<{ id: string }>().id;
      const roleId = await createRole(db(), 'admin', [
        { action: 'deployments.manage' as GrantSpec['action'], modelId: null },
        { action: 'changes.manage' as GrantSpec['action'], modelId: null },
      ]);
      const person = await createAdmin(db(), { roleKeys: [] });
      expectStatus(
        await admin.request({
          method: 'PATCH',
          url: `/api/admin/users/${person.id}`,
          payload: { assignments: [{ roleId, siteId: otherId }] },
        }),
        200,
      );
      const session = await login(testApp.app, person);
      const headers = { ...session.headers, [SITE_HEADER]: 'other' };
      const asOther = (url: string, payload: object) =>
        testApp.app.inject({ method: 'POST', url, payload, headers });
      let tokenSent = false;
      upstream.intercept((_path, req) => {
        tokenSent ||= req.headers.authorization === `Bearer ${UPSTREAM_TOKEN}`;
        return false;
      });
      const create = (name: string) =>
        asOther('/api/admin/environments', {
          name,
          url: upstream.url,
          upstreamSiteKey: 'main',
          token: `\${ENV:${tokenVariable}}`,
          allowPrivateNetwork: true,
        });
      const messageOf = (response: { json: <T>() => T }) =>
        response.json<{ error: { code: string; message: string } }>().error;
      try {
        // The reproduction: URL bound, no workspace bound. Refused, and nothing is sent.
        const unbound = await create('Borrowed');
        expect(unbound.statusCode).toBe(400);
        expect(messageOf(unbound).code).toBe('SECRET_ENV_NOT_ALLOWED');
        // Bound to the workspace the tests run in: the same refusal, word for word, without its key.
        process.env[workspaceVariable] = LOCAL_WORKSPACE;
        const elsewhere = await create('Borrowed');
        expect(elsewhere.statusCode).toBe(400);
        expect(messageOf(elsewhere)).toEqual(messageOf(unbound));
        expect(elsewhere.body).not.toContain(`"${LOCAL_WORKSPACE}"`);
        // A wrong URL with the right workspace reads the same too: the refusal never says which part failed.
        process.env[workspaceVariable] = 'other';
        process.env[urlVariable] = 'https://staging.example.test';
        expect(messageOf(await create('Borrowed'))).toEqual(messageOf(unbound));
        expect(tokenSent).toBe(false);

        // Bound to this workspace and URL: saved, tested and used.
        process.env[urlVariable] = upstream.url;
        const created = expectStatus(await create('Allowed'), 201).json<{
          id: string;
          secretUnreadable: boolean;
        }>();
        expect(created.secretUnreadable).toBe(false);
        expect(
          expectStatus(await asOther(`/api/admin/environments/${created.id}/test`, {}), 200).json<{
            ok: boolean;
          }>().ok,
        ).toBe(true);
        expect(tokenSent).toBe(true);

        // The operator gives the token to another workspace: this one's next use is refused before sending.
        process.env[workspaceVariable] = LOCAL_WORKSPACE;
        tokenSent = false;
        const setId = serve([entryRecord(randomUUID(), { [field('title')]: 'Borrowed' })]);
        const dryRun = await asOther(`/api/admin/environments/${created.id}/dry-run`, { changeSetId: setId });
        expect(dryRun.statusCode).toBe(400);
        expect(messageOf(dryRun)).toEqual(messageOf(unbound));
        const tested = expectStatus(
          await asOther(`/api/admin/environments/${created.id}/test`, {}),
          200,
        ).json<{ ok: boolean; checks: Array<{ code: string | null }> }>();
        expect(tested.ok).toBe(false);
        expect(tested.checks[0]?.code).toBe('SECRET_ENV_NOT_ALLOWED');
        expect(tokenSent).toBe(false);
        const listed = expectStatus(
          await testApp.app.inject({ method: 'GET', url: '/api/admin/environments', headers }),
          200,
        ).json<Array<{ id: string; secretUnreadable: boolean }>>();
        expect(listed.find((item) => item.id === created.id)?.secretUnreadable).toBe(true);
      } finally {
        upstream.intercept(undefined);
        delete process.env[tokenVariable];
        delete process.env[urlVariable];
        delete process.env[workspaceVariable];
      }
    });

    it('caps the dry runs in progress on this server, whoever runs them, and says when to retry (L-C)', async () => {
      const stuck = Array.from({ length: PROMOTION_DRY_RUN_MAX_CONCURRENT }, () => randomUUID());
      const held: ServerResponse[] = [];
      upstream.intercept((path, _req, res) => {
        const setId = stuck.find((id) => path === `/change-sets/${id}/bundle`);
        if (!setId) {
          return false;
        }
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(toPromotionLine(header(setId)));
        held.push(res);
        return true;
      });
      const call = (client: SchemaClient, changeSetId: string) =>
        client.post(`/api/admin/environments/${environmentId}/dry-run`, { changeSetId });
      // One token each, as someone who may create tokens would: the per-caller limit lets every one through.
      const callers = await Promise.all(
        stuck.map(async () => schemaClient(testApp.app, await createRoleToken(db()))),
      );
      const another = schemaClient(testApp.app, await createRoleToken(db()));
      let running: Array<Promise<unknown>> = [];
      try {
        running = callers.map((caller, index) => call(caller, stuck[index] as string));
        await waitFor(async () => held.length === stuck.length, {
          description: 'every slow dry run to reach the upstream',
        });
        const refused = await call(another, serve([]));
        expect(refused.statusCode).toBe(429);
        expect(refused.headers['retry-after']).toBe(String(PROMOTION_DRY_RUN_RETRY_AFTER_SECONDS));
        expect(refused.json()).toMatchObject({
          error: {
            code: 'PROMOTION_DRY_RUN_BUSY',
            details: { retryAfter: PROMOTION_DRY_RUN_RETRY_AFTER_SECONDS },
          },
        });
      } finally {
        upstream.intercept(undefined);
        for (const response of held) {
          response.destroy();
        }
        await Promise.allSettled(running);
      }
      // Room again once the stopped dry runs ended.
      await waitFor(async () => (await call(another, serve([]))).statusCode === 200, {
        description: 'a dry run to start again',
      });
    });
  });
});
