import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDefinition } from '@shapio/schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROMOTION_ERRORS } from '../src/constants/promotion.js';
import { PUBLISHING_JOBS } from '../src/constants/publishing.js';
import { PRIMARY_SITE_ID } from '../src/constants/sites.js';
import { SHAPIO_VERSION } from '../src/constants/version.js';
import {
  PROMOTION_FORMAT,
  PROMOTION_FORMAT_VERSION,
  toPromotionLine,
  type PromotedFrom,
  type PromotionRecord,
} from '../src/content/promotion/format.js';
import { createUrlBuilder } from '../src/helpers/publicUrl.js';
import { createJobHandlers } from '../src/jobs/handlers/index.js';
import { createWorker, type Worker } from '../src/jobs/worker.js';
import { createPublishingJobEnvironment } from '../src/publishing/jobEnvironment.js';
import { createPublishingJobHandlers } from '../src/publishing/jobs.js';
import { createPublishingRuntime } from '../src/publishing/runtime.js';
import {
  createDefinition,
  createRole,
  createTokenForRole,
  expectStatus,
  fieldIdOf,
  type ModelBody,
} from './helpers/content.js';
import type { TestApp } from './helpers/createTestApp.js';
import { createPublishingTestApp, drainJobs, type FakeDns } from './helpers/publishing.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { silentLogger } from './helpers/silentLogger.js';
import { useTestDatabase } from './helpers/testDatabase.js';

/**
 * Pulling a change set from an environment, the target side, against a fake upstream that
 * serves hand-built bundles: environments, the dry run, rights, a pull, idempotency, discard, caps and cleanup.
 * The pull against a real upstream instance is in promotionPullInstances.int.test.ts.
 */
type Answer = { status: number; body: string | Buffer; headers?: Record<string, string> };
type PlanEntry = {
  entryId: string;
  status: string;
  reason: string | null;
  targetPin: string;
  title: string | null;
  fields: Array<{ apiKey: string }>;
};
type Plan = {
  ok: boolean;
  conflicts: number;
  entries: PlanEntry[];
  permissions: { refused: Array<{ kind: string; action: string }> };
};
type Promotion = {
  id: string;
  status: string;
  changeSetId: string | null;
  error: { code: string; message: string } | null;
  plan: Plan | null;
};

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** An upstream that answers the export endpoints from what the test put in `sets` and `files`. */
const startUpstream = async () => {
  const bundles = new Map<string, () => Answer>();
  const files = new Map<string, Answer>();
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').replace('/api/admin/promotion-export', '');
    let answer: Answer = { status: 404, body: '{"error":{"code":"NOT_FOUND","message":"nope"}}' };
    if (
      req.headers['shapio-schema-version'] !== undefined ||
      req.headers.authorization !== 'Bearer upstream-token'
    ) {
      answer = { status: 401, body: '{"error":{"code":"UNAUTHORIZED","message":"no"}}' };
    } else if (path === '/capabilities') {
      answer = {
        status: 200,
        body: JSON.stringify({
          shapioVersion: SHAPIO_VERSION,
          workspace: { key: 'main', name: 'Main' },
          schemaVersion: 'up:1',
          snapshot: 3,
          exportOnly: true,
        }),
      };
    } else if (path.startsWith('/change-sets?') || path === '/change-sets') {
      answer = { status: 200, body: JSON.stringify({ items: [], nextCursor: null }) };
    } else {
      const bundle = /^\/change-sets\/([^/]+)\/bundle$/.exec(path);
      const media = /^\/change-sets\/[^/]+\/media\/([^/]+)$/.exec(path);
      answer = (bundle && bundles.get(bundle[1] ?? '')?.()) || (media && files.get(media[1] ?? '')) || answer;
    }
    res.writeHead(answer.status, { 'content-type': 'application/octet-stream', ...answer.headers });
    res.end(answer.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    serve: (setId: string, records: PromotionRecord[] | string) =>
      bundles.set(setId, () => ({
        status: 200,
        body: typeof records === 'string' ? records : records.map(toPromotionLine).join(''),
      })),
    file: (assetId: string, answer: Answer) => files.set(assetId, answer),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

describe('pulling a change set (target side)', () => {
  const database = useTestDatabase();
  const mediaPath = mkdtempSync(join(tmpdir(), 'shapio-pull-media-'));
  let testApp: TestApp & { dns: FakeDns };
  let admin: SchemaClient;
  let upstream: Awaited<ReturnType<typeof startUpstream>>;
  let worker: Worker;
  let page: ModelBody;
  let titleId: string;
  let bodyId: string;
  let environmentId: string;

  const header = (setId: string, title = 'Launch'): PromotionRecord => ({
    type: 'header',
    format: PROMOTION_FORMAT,
    formatVersion: PROMOTION_FORMAT_VERSION,
    shapioVersion: SHAPIO_VERSION,
    upstream: { url: upstream.url, siteKey: 'main', schemaVersion: 'up:1' },
    changeSet: {
      id: setId,
      title,
      description: 'From dev',
      shippedSeq: 3,
      shippedAt: new Date().toISOString(),
      promotedFrom: null,
    },
    counts: {},
  });
  const entryRecord = (
    id: string,
    data: Record<string, unknown>,
    expectedHash: string | null = null,
  ): PromotionRecord => ({
    type: 'entry',
    id,
    modelId: page.definition.id,
    singleton: false,
    locales: [
      {
        locale: 'en',
        action: 'publish',
        data,
        expectedHash,
        source: { revisionId: randomUUID(), createdAt: new Date().toISOString() },
      },
    ],
  });
  const end: PromotionRecord = { type: 'end', counts: {} };

  const dryRun = (client: SchemaClient, changeSetId: string, overwrite?: unknown) =>
    client.post(`/api/admin/environments/${environmentId}/dry-run`, {
      changeSetId,
      ...(overwrite ? { overwrite } : {}),
    });
  const pull = async (client: SchemaClient, changeSetId: string, overwrite?: unknown): Promise<Promotion> => {
    const started = expectStatus(
      await client.post('/api/admin/promotions', {
        environmentId,
        changeSetId,
        ...(overwrite ? { overwrite } : {}),
      }),
      202,
    ).json<Promotion>();
    await drainJobs(worker, database.current.db, { types: [PUBLISHING_JOBS.changeSetPull] });
    return expectStatus(await admin.get(`/api/admin/promotions/${started.id}`), 200).json<Promotion>();
  };
  const publishedEntry = async (title: string) => {
    const created = expectStatus(
      await admin.post('/api/admin/content/page', { data: { title, body: 'b' } }),
      201,
    ).json<{ id: string }>();
    expectStatus(await admin.post(`/api/admin/content/page/${created.id}/publish`, {}), 200);
    return created.id;
  };
  const setsWithKey = () =>
    database.current.db
      .selectFrom('change_sets')
      .select(['id', 'status', 'promotion_key'])
      .where('promoted_from', 'is not', null)
      .execute();
  /** A client whose admin token holds `changes.manage` and these grants on `page`. */
  const limitedClient = async (
    grants: Array<{ action: 'read' | 'update' | 'create'; fieldIds?: string[] }>,
  ) => {
    const roleId = await createRole(database.current.db, 'admin', [
      { action: 'changes.manage' as 'read', modelId: null },
      ...grants.map((grant) => ({
        action: grant.action,
        modelId: page.definition.id,
        fieldIds: grant.fieldIds ?? null,
      })),
    ]);
    return schemaClient(testApp.app, await createTokenForRole(database.current.db, roleId));
  };

  beforeAll(async () => {
    upstream = await startUpstream();
    testApp = await createPublishingTestApp(database.current, {
      // Many dry runs and pulls from one admin in a minute: the limit itself is tested in
      // promotionHostileUpstream.int.test.ts.
      env: { MEDIA_PATH: mediaPath, PROMOTION_RATE_LIMIT_MAX: '1000' },
    });
    testApp.dns.set('public.test', '93.184.216.34');
    admin = schemaClient(testApp.app, await createRoleToken(database.current.db));
    page = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'page',
      label: 'Page',
      fields: [
        { apiKey: 'title', label: 'Title', type: 'string', required: true },
        { apiKey: 'body', label: 'Body', type: 'string' },
      ],
    });
    titleId = fieldIdOf(page, 'title');
    bodyId = fieldIdOf(page, 'body');
    const runtime = createPublishingRuntime({
      db: database.current.db,
      signingSecret: testApp.app.signingSecret,
      urls: createUrlBuilder(testApp.app.config.server),
      config: testApp.app.config.publishing,
      log: silentLogger,
      resolve: testApp.dns.resolver,
    });
    worker = createWorker({
      db: database.current.db,
      handlers: createJobHandlers(
        createPublishingJobHandlers(createPublishingJobEnvironment(runtime), {
          storage: testApp.app.mediaStorage,
          maxUploadBytes: testApp.app.config.storage.maxUploadBytes,
          allowedTypes: testApp.app.config.storage.allowedTypes,
        }),
      ),
      subscribers: [],
      workerId: `test-${randomUUID()}`,
      concurrency: 2,
      pollIntervalMs: 20,
      leaseMs: 10_000,
      log: silentLogger,
    });
  });

  afterAll(async () => {
    await worker?.stop(500);
    await testApp?.app.close();
    await upstream?.close();
    rmSync(mediaPath, { recursive: true, force: true });
  });

  describe('environments', () => {
    it('stores the token write-only and refuses this instance, another workspace of it, and plain http to a public host', async () => {
      const created = expectStatus(
        await admin.post('/api/admin/environments', {
          name: 'Dev',
          url: `${upstream.url}/`,
          upstreamSiteKey: 'main',
          token: 'upstream-token',
          allowPrivateNetwork: true,
        }),
        201,
      ).json<Record<string, unknown>>();
      environmentId = created.id as string;
      expect(created).toMatchObject({ url: upstream.url, hasSecret: true, secretEnvRef: null });
      expect(JSON.stringify(created)).not.toContain('upstream-token');

      const self = testApp.app.config.server.publicUrl;
      const primary = await database.current.db
        .selectFrom('sites')
        .select('key')
        .where('id', '=', PRIMARY_SITE_ID)
        .executeTakeFirstOrThrow();
      const refuse = async (body: Record<string, unknown>, code: string) =>
        expect(
          (
            await admin.post('/api/admin/environments', {
              name: `x${randomUUID()}`,
              token: 't',
              allowPrivateNetwork: true,
              ...body,
            })
          ).json(),
        ).toMatchObject({ error: { code } });
      await refuse({ url: self, upstreamSiteKey: primary.key }, PROMOTION_ERRORS.environmentIsSelf);
      await refuse({ url: self, upstreamSiteKey: `${primary.key}-other` }, PROMOTION_ERRORS.sameInstance);
      await refuse({ url: 'http://public.test', upstreamSiteKey: 'main' }, PROMOTION_ERRORS.insecureUrl);
    });

    it('tests the upstream: version, workspace and an export-only token', async () => {
      const result = expectStatus(
        await admin.post(`/api/admin/environments/${environmentId}/test`, {}),
        200,
      ).json<{
        ok: boolean;
        checks: Array<{ name: string; ok: boolean }>;
      }>();
      expect(result.ok).toBe(true);
      expect(result.checks.every((check) => check.ok)).toBe(true);
    });
  });

  describe('dry run and rights', () => {
    it('lists a changed target entry as a conflict for a full reader, and nothing per entry for a field-limited one', async () => {
      const entryId = await publishedEntry('On target');
      const setId = randomUUID();
      upstream.serve(setId, [
        header(setId),
        entryRecord(entryId, { [titleId]: 'From dev', [bodyId]: 'secret' }, null),
        end,
      ]);
      const reader = await limitedClient([{ action: 'read' }, { action: 'update' }]);
      const plan = expectStatus(await dryRun(reader, setId), 200).json<Plan>();
      expect(plan.ok).toBe(false);
      const [item] = plan.entries;
      expect(item).toMatchObject({ entryId, status: 'conflict', reason: 'changedOnTarget' });
      // An opaque pin, never a content hash a reader could test guesses of hidden fields against.
      expect(item?.targetPin).toMatch(/^pin:[0-9a-f]{64}$/);
      expect(item?.fields.map((field) => field.apiKey)).toEqual(['title', 'body']);
      // The title is what the item publishes, read under the schema the set forms.
      expect(item?.title).toBe('From dev');
      expect(plan.permissions.refused).toEqual([]);

      // A puller who may read only some fields learns nothing per entry and may not pull.
      const masked = await limitedClient([{ action: 'read', fieldIds: [titleId] }, { action: 'update' }]);
      const limited = expectStatus(await dryRun(masked, setId), 200).json<Plan>();
      expect(limited.entries[0]).toMatchObject({
        status: 'restricted',
        reason: null,
        title: null,
        targetPin: null,
        fields: [],
      });
      expect(limited.permissions.refused).toEqual([
        expect.objectContaining({ kind: 'model', action: 'read' }),
      ]);
    });

    it('summarizes field values like the review, and titles a related entry only for a caller who may read its type', async () => {
      const author = await createDefinition(admin, {
        kind: 'collection',
        apiKey: 'pullAuthor',
        label: 'Author',
        fields: [{ apiKey: 'name', label: 'Name', type: 'string', required: true }],
      });
      const story = await createDefinition(admin, {
        kind: 'collection',
        apiKey: 'pullStory',
        label: 'Story',
        fields: [
          { apiKey: 'title', label: 'Title', type: 'string', required: true },
          { apiKey: 'body', label: 'Body', type: 'richtext' },
          {
            apiKey: 'author',
            label: 'Author',
            type: 'relation',
            settings: { target: author.definition.id, cardinality: 'one' },
          },
        ],
      });
      const authorId = expectStatus(
        await admin.post('/api/admin/content/pullAuthor', { data: { name: 'Priya Raman' } }),
        201,
      ).json<{ id: string }>().id;
      expectStatus(await admin.post(`/api/admin/content/pullAuthor/${authorId}/publish`, {}), 200);
      const setId = randomUUID();
      const body = {
        format: 'shapio-richtext',
        version: 1,
        doc: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Two seasons' }] }],
        },
      };
      upstream.serve(setId, [
        header(setId),
        {
          ...entryRecord(randomUUID(), {}),
          modelId: story.definition.id,
          locales: [
            {
              locale: 'en',
              action: 'publish',
              data: {
                [fieldIdOf(story, 'title')]: 'A new story',
                [fieldIdOf(story, 'body')]: body,
                [fieldIdOf(story, 'author')]: authorId,
              },
              expectedHash: null,
              source: { revisionId: randomUUID(), createdAt: new Date().toISOString() },
            },
          ],
        } as PromotionRecord,
        end,
      ]);
      const clientWith = async (readsAuthors: boolean) =>
        schemaClient(
          testApp.app,
          await createTokenForRole(
            database.current.db,
            await createRole(database.current.db, 'admin', [
              { action: 'changes.manage' as 'read', modelId: null },
              ...(['read', 'update', 'create'] as const).map((action) => ({
                action,
                modelId: story.definition.id,
              })),
              ...(readsAuthors ? [{ action: 'read' as const, modelId: author.definition.id }] : []),
            ]),
          ),
        );
      type Field = {
        apiKey: string;
        type: string;
        summary: { before: string | null; after: string | null };
      };
      const fieldsFor = async (client: SchemaClient) =>
        new Map(
          (
            expectStatus(await dryRun(client, setId), 200).json<{ entries: Array<{ fields: Field[] }> }>()
              .entries[0]?.fields ?? []
          ).map((field) => [field.apiKey, field]),
        );

      const full = await fieldsFor(await clientWith(true));
      expect(full.get('body')).toMatchObject({
        type: 'richtext',
        summary: { before: null, after: 'Two seasons' },
      });
      expect(full.get('author')).toMatchObject({ type: 'relation', summary: { after: 'Priya Raman' } });

      // No read grant on authors: the relation shows its stored ID, never the author's name.
      const partial = await fieldsFor(await clientWith(false));
      expect(partial.get('author')).toMatchObject({ type: 'relation', summary: { after: authorId } });
      expect(JSON.stringify([...partial.values()])).not.toContain('Priya Raman');
    });

    it('refuses a field-limited write grant, in the dry run and in the pull', async () => {
      const setId = randomUUID();
      upstream.serve(setId, [header(setId), entryRecord(randomUUID(), { [titleId]: 'New' }), end]);
      const limited = await limitedClient([
        { action: 'read' },
        { action: 'update', fieldIds: [titleId] },
        { action: 'create' },
      ]);
      const plan = expectStatus(await dryRun(limited, setId), 200).json<Plan>();
      expect(plan.permissions.refused).toEqual([
        expect.objectContaining({ kind: 'model', action: 'update' }),
      ]);
      const pulled = await pull(limited, setId);
      expect(pulled).toMatchObject({
        status: 'refused',
        changeSetId: null,
        error: { code: PROMOTION_ERRORS.refused },
      });
      expect((await setsWithKey()).length).toBe(0);
    });
  });

  describe('pulling', () => {
    let setId: string;
    let newEntryId: string;
    let arrived: string;

    it('creates an open set with pulled items, a new entry left for the ship, and an overwrite chosen in the dry run', async () => {
      const existing = await publishedEntry('Target version');
      setId = randomUUID();
      newEntryId = randomUUID();
      upstream.serve(setId, [
        header(setId),
        entryRecord(newEntryId, { [titleId]: 'Brand new' }),
        entryRecord(existing, { [titleId]: 'Dev version' }, null),
        end,
      ]);
      const plan = expectStatus(await dryRun(admin, setId), 200).json<Plan>();
      const conflict = plan.entries.find((entry) => entry.entryId === existing);
      expect(conflict).toMatchObject({ status: 'conflict', reason: 'changedOnTarget', title: 'Dev version' });
      expect(plan.entries.find((entry) => entry.entryId === newEntryId)?.title).toBe('Brand new');
      const overwrite = [{ entryId: existing, locale: 'en', targetPin: conflict?.targetPin }];
      expect(expectStatus(await dryRun(admin, setId, overwrite), 200).json<Plan>()).toMatchObject({
        ok: true,
        conflicts: 0,
      });

      const pulled = await pull(admin, setId, overwrite);
      expect(pulled).toMatchObject({ status: 'done', error: null });
      arrived = pulled.changeSetId as string;
      const set = expectStatus(await admin.get(`/api/admin/change-sets/${arrived}`), 200).json<{
        status: string;
        promotedFrom: PromotedFrom | null;
        items: Array<{ entryId: string; newEntry: boolean; title: string | null }>;
      }>();
      expect(set).toMatchObject({ status: 'open' });
      // The upstream set was its own origin: the origin is the direct upstream and names the environment here.
      expect(set.promotedFrom).toMatchObject({
        origin: {
          environmentName: 'Dev',
          url: upstream.url,
          siteKey: 'main',
          changeSetId: setId,
          shippedSeq: 3,
        },
        via: [],
        promotionId: pulled.id,
      });
      const listed = expectStatus(await admin.get('/api/admin/change-sets'), 200).json<{
        items: Array<{ id: string; promotedFrom: PromotedFrom | null }>;
      }>();
      expect(listed.items.find((item) => item.id === arrived)?.promotedFrom).toEqual(set.promotedFrom);
      expect(
        listed.items.filter((item) => item.id !== arrived).every((item) => item.promotedFrom === null),
      ).toBe(true);
      expect(set.items).toHaveLength(2);
      expect(set.items.find((item) => item.entryId === newEntryId)).toMatchObject({
        newEntry: true,
        title: 'Brand new',
      });
      expect(set.items.find((item) => item.entryId === existing)).toMatchObject({ newEntry: false });
      const items = await database.current.db
        .selectFrom('change_set_items')
        .select(['entry_id', 'promotion'])
        .where('change_set_id', '=', arrived)
        .execute();
      const overwritten = items.find((item) => item.entry_id === existing)?.promotion as {
        overwrite?: unknown;
      };
      // The set keeps the state hash the pin stood for (the ship checks it), never the pin.
      expect((overwritten.overwrite as { targetHash?: unknown }).targetHash).toMatch(/^sha256:/);
      // The new entry has no row until the set ships: its item names it.
      const fresh = items.find((item) => item.entry_id === null)?.promotion as { newEntryId?: string };
      expect(fresh.newEntryId).toBe(newEntryId);
      expect(
        await database.current.db.selectFrom('entries').select('id').where('id', '=', newEntryId).execute(),
      ).toHaveLength(0);
      const review = expectStatus(await admin.get(`/api/admin/change-sets/${arrived}/review`), 200).json<{
        entries: Array<{
          entryId: string;
          pulled: boolean;
          newEntry: boolean;
          overwrites: boolean;
          title: string | null;
        }>;
        checks: { blocking: unknown[] };
      }>();
      expect(review.entries.find((entry) => entry.entryId === newEntryId)).toMatchObject({
        pulled: true,
        newEntry: true,
        overwrites: false,
        title: 'Brand new',
      });
      // The overwrite chosen in the dry run: this item replaces what was changed on this workspace.
      expect(review.entries.find((entry) => entry.entryId === existing)).toMatchObject({
        pulled: true,
        newEntry: false,
        overwrites: true,
      });
      const events = await database.current.db
        .selectFrom('outbox_events')
        .select('type')
        .where('aggregate_id', '=', arrived)
        .execute();
      expect(events.map((event) => event.type)).toContain('change_set.pulled');
    });

    it('refuses the same upstream set again while a set holds it', async () => {
      const again = await admin.post('/api/admin/promotions', { environmentId, changeSetId: setId });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({
        error: { code: PROMOTION_ERRORS.alreadyPulled, details: { changeSetId: arrived } },
      });
      const incoming = await admin.get(`/api/admin/environments/${environmentId}/incoming`);
      expect(incoming.statusCode).toBe(200);
    });

    it('reports another set that would create the same entry as a conflict', async () => {
      const otherSet = randomUUID();
      upstream.serve(otherSet, [
        header(otherSet, 'Also new'),
        entryRecord(newEntryId, { [titleId]: 'Brand new again' }),
        end,
      ]);
      const plan = expectStatus(await dryRun(admin, otherSet), 200).json<Plan>();
      expect(plan.ok).toBe(false);
      expect(plan.entries[0]).toMatchObject({ status: 'conflict', reason: 'pendingInOtherSet' });
    });

    it('makes no second set when a job is retried after the creating step committed', async () => {
      const [row] = await database.current.db
        .selectFrom('promotions')
        .select(['id', 'job_id'])
        .where('change_set_id', '=', arrived)
        .execute();
      await database.current.db
        .updateTable('promotions')
        .set({ status: 'creating' })
        .where('id', '=', row?.id ?? '')
        .execute();
      await database.current.db
        .updateTable('jobs')
        .set({ status: 'pending', run_at: new Date(), attempts: 0 })
        .where('id', '=', row?.job_id ?? '')
        .execute();
      await drainJobs(worker, database.current.db, { types: [PUBLISHING_JOBS.changeSetPull] });
      expect((await setsWithKey()).filter((set) => set.promotion_key !== null)).toHaveLength(1);
      expect(
        expectStatus(await admin.get(`/api/admin/promotions/${row?.id ?? ''}`), 200).json(),
      ).toMatchObject({
        status: 'done',
        changeSetId: arrived,
      });
    });

    it('frees the key when the arrived set is discarded, leaving no entry behind', async () => {
      expectStatus(await admin.post(`/api/admin/change-sets/${arrived}/discard`, {}), 200);
      expect((await setsWithKey()).find((set) => set.id === arrived)?.promotion_key).toBeNull();
      expect(
        await database.current.db.selectFrom('entries').select('id').where('id', '=', newEntryId).execute(),
      ).toHaveLength(0);
      // A discarded set no longer holds the entry: another set may create it.
      const otherSet = randomUUID();
      upstream.serve(otherSet, [
        header(otherSet, 'Now free'),
        entryRecord(newEntryId, { [titleId]: 'X' }),
        end,
      ]);
      expect(expectStatus(await dryRun(admin, otherSet), 200).json<Plan>().entries[0]).toMatchObject({
        status: 'added',
      });
      const again = await pull(admin, setId);
      expect(again.status).toBe('refused');
      // Refused only because the overwrite was not chosen again (the target entry still differs). The pull keeps
      // statuses only; the dry run names the reason.
      expect(again.plan?.entries.map((entry) => entry.status)).toContain('conflict');
      expect(
        expectStatus(await dryRun(admin, setId), 200)
          .json<Plan>()
          .entries.map((entry) => entry.reason),
      ).toContain('changedOnTarget');
    });
  });

  describe('a set that creates a model and publishes entries of it', () => {
    it('pulls it and ships it in one go: the model first, then the entries it creates', async () => {
      const parsed = parseDefinition({
        id: randomUUID(),
        kind: 'collection',
        apiKey: 'note',
        label: 'Note',
        fields: [{ apiKey: 'text', label: 'Text', type: 'string', required: true }],
      });
      if (!parsed.ok) {
        throw new Error('the test definition does not parse');
      }
      const note = parsed.definition;
      const textId = note.fields[0]?.id ?? '';
      const setId = randomUUID();
      const [first, second] = [randomUUID(), randomUUID()];
      const noteRecord = (entryId: string, text: string): PromotionRecord => ({
        type: 'entry',
        id: entryId,
        modelId: note.id,
        singleton: false,
        locales: [
          {
            locale: 'en',
            action: 'publish',
            data: { [textId]: text },
            expectedHash: null,
            source: { revisionId: randomUUID(), createdAt: new Date().toISOString() },
          },
        ],
      });
      upstream.serve(setId, [
        header(setId, 'Notes'),
        {
          type: 'definition',
          id: note.id,
          kind: 'collection',
          scope: 'site',
          beforeHash: null,
          definition: note as unknown as Record<string, unknown>,
        },
        noteRecord(first, 'First note'),
        noteRecord(second, 'Second note'),
        end,
      ]);
      const plan = expectStatus(await dryRun(admin, setId), 200).json<Plan>();
      expect(plan).toMatchObject({ ok: true, conflicts: 0 });
      expect(plan.entries.map((entry) => entry.status)).toEqual(['added', 'added']);

      const pulled = await pull(admin, setId);
      expect(pulled).toMatchObject({ status: 'done', error: null });
      const arrived = pulled.changeSetId as string;
      const view = expectStatus(await admin.get(`/api/admin/change-sets/${arrived}`), 200).json<{
        version: number;
        items: Array<{ kind: string; entryId?: string; newEntry?: boolean; modelKey?: string | null }>;
      }>();
      expect(view.items.filter((item) => item.kind === 'entry')).toEqual([
        expect.objectContaining({ entryId: first, newEntry: true, modelKey: 'note' }),
        expect.objectContaining({ entryId: second, newEntry: true, modelKey: 'note' }),
      ]);
      const review = expectStatus(await admin.get(`/api/admin/change-sets/${arrived}/review`), 200).json<{
        checks: { blocking: unknown[] };
      }>();
      expect(review.checks.blocking).toEqual([]);

      const shipping = await admin.post(`/api/admin/change-sets/${arrived}/ship`, {
        expectedVersion: view.version,
        acknowledgeBreaking: true,
        acknowledgeDestructive: true,
      });
      expect([200, 202]).toContain(shipping.statusCode);
      await drainJobs(worker, database.current.db, {
        types: [PUBLISHING_JOBS.changeSetShip, 'schema.followUp'],
      });
      expect(
        expectStatus(await admin.get(`/api/admin/change-sets/${arrived}`), 200).json<{ status: string }>(),
      ).toMatchObject({ status: 'shipped' });
      for (const [entryId, text] of [
        [first, 'First note'],
        [second, 'Second note'],
      ] as const) {
        expect(
          expectStatus(await admin.get(`/api/admin/content/note/${entryId}`), 200).json<{
            status: string;
            data: { text: string };
          }>(),
        ).toMatchObject({ status: 'published', data: { text } });
      }
    });
  });

  describe('item IDs', () => {
    it('reports malformed or repeated item IDs in the dry run, before anything is pulled', async () => {
      const link = await createDefinition(
        admin,
        {
          kind: 'component',
          apiKey: 'pulllink',
          label: 'Link',
          fields: [{ apiKey: 'text', label: 'Text', type: 'string' }],
        },
        'components',
      );
      const card = await createDefinition(admin, {
        kind: 'collection',
        apiKey: 'card',
        label: 'Card',
        fields: [
          { apiKey: 'title', label: 'Title', type: 'string' },
          {
            apiKey: 'links',
            label: 'Links',
            type: 'component',
            settings: { component: link.definition.id, repeatable: true },
          },
        ],
      });
      const textOf = fieldIdOf(link, 'text');
      const cardRecord = (entryId: string, ids: unknown[]): PromotionRecord => ({
        type: 'entry',
        id: entryId,
        modelId: card.definition.id,
        singleton: false,
        locales: [
          {
            locale: 'en',
            action: 'publish',
            data: {
              [fieldIdOf(card, 'title')]: 'Card',
              [fieldIdOf(card, 'links')]: ids.map((itemId, index) => ({
                __id: itemId,
                [textOf]: `Link ${index}`,
              })),
            },
            expectedHash: null,
            source: { revisionId: randomUUID(), createdAt: new Date().toISOString() },
          },
        ],
      });
      const setId = randomUUID();
      const [repeated, malformed, fine] = [randomUUID(), randomUUID(), randomUUID()];
      upstream.serve(setId, [
        header(setId, 'Cards'),
        cardRecord(repeated, ['sameid000001', 'sameid000001']),
        cardRecord(malformed, ['x'.repeat(65)]),
        cardRecord(fine, ['oneid0000001', 'twoid0000002']),
        end,
      ]);
      const plan = expectStatus(await dryRun(admin, setId), 200).json<Plan>();
      expect(plan.ok).toBe(false);
      expect(Object.fromEntries(plan.entries.map((entry) => [entry.entryId, entry.reason]))).toEqual({
        [repeated]: 'invalidItemIds',
        [malformed]: 'invalidItemIds',
        [fine]: null,
      });
      expect((await pull(admin, setId)).status).toBe('refused');
    });
  });

  describe('failures write nothing', () => {
    const nothingWritten = async (entryId: string) => {
      expect(
        await database.current.db.selectFrom('entries').select('id').where('id', '=', entryId).execute(),
      ).toHaveLength(0);
    };

    it('deletes the media files of a pull that fails partway', async () => {
      const setId = randomUUID();
      const entryId = randomUUID();
      const good = Buffer.from('first file');
      const [first, second] = [randomUUID(), randomUUID()];
      const asset = (id: string, file: Buffer): PromotionRecord => ({
        type: 'mediaAsset',
        id,
        folderId: null,
        filename: 'file.txt',
        mimeType: 'text/plain',
        sizeBytes: file.length,
        width: null,
        height: null,
        sha256: sha(file),
        alt: '',
        caption: '',
        focalX: null,
        focalY: null,
        visibility: 'public',
        storageKey: `public/${id}/file.txt`,
      });
      upstream.file(first, { status: 200, body: good });
      upstream.file(second, {
        status: 404,
        body: '{"error":{"code":"NOT_FOUND","message":"not in the set"}}',
      });
      upstream.serve(setId, [
        header(setId),
        asset(first, good),
        asset(second, Buffer.from('other')),
        entryRecord(entryId, { [titleId]: 'x' }),
        end,
      ]);
      const pulled = await pull(admin, setId);
      expect(pulled).toMatchObject({ status: 'failed', changeSetId: null });
      expect(await testApp.app.mediaStorage.active.exists(`public/${first}/file.txt`)).toBe(false);
      await nothingWritten(entryId);
    });

    const capCases: Array<[string, (setId: string, entryId: string) => string]> = [
      [
        'an oversized line',
        (setId, entryId) =>
          [header(setId), entryRecord(entryId, { [titleId]: 'x'.repeat(17 * 1024 * 1024) }), end]
            .map(toPromotionLine)
            .join(''),
      ],
      [
        'too deep JSON',
        (setId, entryId) => {
          let deep: unknown = 'x';
          for (let i = 0; i < 300; i += 1) {
            deep = [deep];
          }
          return [header(setId), entryRecord(entryId, { [titleId]: deep }), end]
            .map(toPromotionLine)
            .join('');
        },
      ],
      [
        'too many records',
        (setId, entryId) =>
          [
            header(setId),
            entryRecord(entryId, { [titleId]: 'x' }),
            ...Array.from({ length: 6 }, (): PromotionRecord => ({
              type: 'entry',
              id: randomUUID(),
              modelId: page.definition.id,
              singleton: false,
              locales: Array.from({ length: 1000 }, (_, index) => ({
                locale: `l${index}`,
                action: 'unpublish' as const,
                data: null,
                expectedHash: null,
                source: { revisionId: null, createdAt: null },
              })),
            })),
            end,
          ]
            .map(toPromotionLine)
            .join(''),
      ],
    ];

    for (const [name, build] of capCases) {
      it(`refuses ${name} before anything is written`, async () => {
        const setId = randomUUID();
        const entryId = randomUUID();
        upstream.serve(setId, build(setId, entryId));
        const before = (await setsWithKey()).length;
        expect((await dryRun(admin, setId)).json()).toMatchObject({
          error: { code: PROMOTION_ERRORS.tooLarge },
        });
        const pulled = await pull(admin, setId);
        expect(pulled).toMatchObject({ status: 'failed', error: { code: PROMOTION_ERRORS.tooLarge } });
        expect((await setsWithKey()).length).toBe(before);
        await nothingWritten(entryId);
      });
    }
  });
});
