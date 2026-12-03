import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PUBLISHING_JOBS } from '../src/constants/publishing.js';
import { PRIMARY_SITE_ID, SITE_HEADER } from '../src/constants/sites.js';
import { resolveModelById } from '../src/content/model.js';
import {
  parsePromotionRecord,
  type PromotedFrom,
  type PromotionDefinitionRecord,
  type PromotionEntryRecord,
  type PromotionHeaderRecord,
  type PromotionMediaAssetRecord,
  type PromotionRecord,
} from '../src/content/promotion/format.js';
import { promotionContentHash } from '../src/content/promotion/hash.js';
import { hashToken } from '../src/helpers/tokens.js';
import type { Worker } from '../src/jobs/worker.js';
import { PROMOTION_EXPORT_RATE_LIMITS } from '../src/routes/admin/rateLimits.js';
import { clearLensCaches } from '../src/schema/lens/views.js';
import { clearPromotionPlanCache } from '../src/services/promotionExport.js';
import { createAdmin, login } from './helpers/adminIdentity.js';
import {
  createDefinition,
  createRole,
  createTokenForRole,
  expectStatus,
  roleKeyOf,
  type EntryBody,
  type ModelBody,
} from './helpers/content.js';
import type { TestApp } from './helpers/createTestApp.js';
import { createPng, runMediaJobs, uploadAsset, type MediaAssetBody } from './helpers/media.js';
import { createPublishingTestApp, createPublishingWorker, drainJobs } from './helpers/publishing.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { useTestDatabase } from './helpers/testDatabase.js';
import { waitFor } from './helpers/waitFor.js';

/**
 * The upstream side of pulling change sets (plan promotion §4.1, §6, §8): a token whose role holds only
 * `changes.export` reads the workspace's capabilities, its shipped sets, a set's bundle (schema change, entry
 * publishes, an unpublish, a media asset) and the media files that bundle names; everything else is refused.
 */
type ChangeSet = { id: string; status: string; version: number; shippedSnapshot: number | null };

const EXPORT = '/api/admin/promotion-export';

const linesOf = (response: LightMyRequestResponse): PromotionRecord[] =>
  response.body
    .split('\n')
    .filter((line) => line !== '')
    .map((line, index) => parsePromotionRecord(line, index + 1));

const errorCodeOf = (response: LightMyRequestResponse) =>
  response.json<{ error: { code: string } }>().error.code;

describe('promotion export (upstream side)', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let worker: Worker;
  let mediaPath: string;
  let admin: SchemaClient;
  let exporter: SchemaClient;
  let exportToken: string;
  let article: ModelBody;
  let image: MediaAssetBody;
  let unusedImage: MediaAssetBody;
  /** Entries: `edited` was live before the set and changes; `added` is new; `removed` is unpublished. */
  const entries = {} as Record<'edited' | 'added' | 'removed', EntryBody>;
  /** Stored content (keyed by field ID) of the revisions published before the set. */
  const storedBefore = {} as Record<'edited' | 'removed', Record<string, unknown>>;
  let shipped: ChangeSet;
  let contentOnly: ChangeSet;
  let openSet: ChangeSet;
  let blogSet: ChangeSet;

  const createEntry = async (data: Record<string, unknown>, publish = false) =>
    expectStatus(
      await admin.post('/api/admin/content/article', { locale: 'en', data, publish }),
      201,
    ).json<EntryBody>();
  const editEntry = async (id: string, data: Record<string, unknown>) => {
    const current = expectStatus(
      await admin.get(`/api/admin/content/article/${id}?locale=en`),
      200,
    ).json<EntryBody>();
    return expectStatus(
      await admin.put(`/api/admin/content/article/${id}`, {
        locale: 'en',
        expectedVersion: current.version,
        data,
      }),
      200,
    ).json<EntryBody>();
  };
  const createSet = async (title: string, headers: Record<string, string> = {}) =>
    expectStatus(
      await admin.request({ method: 'POST', url: '/api/admin/change-sets', payload: { title }, headers }),
      201,
    ).json<ChangeSet>();
  const getSet = async (id: string) =>
    expectStatus(await admin.get(`/api/admin/change-sets/${id}`), 200).json<ChangeSet>();
  const addItem = async (setId: string, entryId: string, action: 'publish' | 'unpublish') =>
    expectStatus(
      await admin.post(`/api/admin/change-sets/${setId}/items`, {
        modelKey: 'article',
        entryId,
        locale: 'en',
        action,
      }),
      200,
    );
  const shipAndWait = async (setId: string) => {
    const response = await admin.post(`/api/admin/change-sets/${setId}/ship`, {
      expectedVersion: (await getSet(setId)).version,
      acknowledgeBreaking: true,
      acknowledgeDestructive: true,
    });
    if (response.statusCode !== 200 && response.statusCode !== 202) {
      throw new Error(`Ship failed: ${response.statusCode} ${response.body}`);
    }
    await drainJobs(worker, database.current.db, {
      types: [PUBLISHING_JOBS.changeSetShip, 'schema.followUp'],
    });
    await waitFor(async () => (await getSet(setId)).status === 'shipped');
    return getSet(setId);
  };
  const bundleOf = async (client: SchemaClient, setId: string) => {
    const response = expectStatus(await client.get(`${EXPORT}/change-sets/${setId}/bundle`), 200);
    expect(response.headers['content-type']).toContain('application/x-ndjson');
    return { response, records: linesOf(response) };
  };
  /** A workspace-bound token of a new admin role holding exactly these actions. */
  const tokenWith = async (actions: string[]) => {
    const roleId = await createRole(
      database.current.db,
      'admin',
      actions.map((action) => ({ action: action as never, modelId: null })),
    );
    return createRoleToken(
      database.current.db,
      await roleKeyOf(database.current.db, roleId),
      PRIMARY_SITE_ID,
    );
  };

  beforeAll(async () => {
    mediaPath = await mkdtemp(join(tmpdir(), 'shapio-promotion-export-media-'));
    testApp = await createPublishingTestApp(database.current, {
      env: { MEDIA_PATH: mediaPath, RATE_LIMIT_MAX: '100000' },
    });
    worker = createPublishingWorker({ db: database.current.db, app: testApp.app });
    const adminToken = await createRoleToken(database.current.db);
    admin = schemaClient(testApp.app, adminToken);
    exportToken = await tokenWith(['changes.export']);
    exporter = schemaClient(testApp.app, exportToken);
    article = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'article',
      label: 'Article',
      localized: true,
      fields: [
        { apiKey: 'title', label: 'Title', type: 'string', required: true, localized: true },
        { apiKey: 'cover', label: 'Cover', type: 'media', settings: { allowedKinds: ['image'] } },
      ],
    });
    const headers = { authorization: `Bearer ${adminToken}` };
    image = await uploadAsset(testApp.app, headers, {
      file: await createPng(32, 16),
      filename: 'cover.png',
      mimeType: 'image/png',
    });
    unusedImage = await uploadAsset(testApp.app, headers, {
      file: await createPng(8, 8),
      filename: 'unused.png',
      mimeType: 'image/png',
    });
    await runMediaJobs(testApp.app, database.current.db);

    entries.edited = await createEntry({ title: 'Before' }, true);
    entries.removed = await createEntry({ title: 'To remove' }, true);
    for (const name of ['edited', 'removed'] as const) {
      storedBefore[name] = (
        await database.current.db
          .selectFrom('content_revisions')
          .select('data')
          .where('id', '=', entries[name].revisionId)
          .executeTakeFirstOrThrow()
      ).data;
    }
    entries.added = await createEntry({ title: 'New', cover: image.id });
    await editEntry(entries.edited.id, { title: 'After' });

    // One set: a schema change (a new field), two publishes and an unpublish.
    const set = await createSet('Launch');
    expectStatus(
      await admin.put(`/api/admin/change-sets/${set.id}/schema/${article.definition.id}`, {
        category: 'model',
        definition: {
          ...article.definition,
          fields: [...article.definition.fields, { apiKey: 'summary', label: 'Summary', type: 'string' }],
        },
        baseVersion: article.version,
      }),
      200,
    );
    await addItem(set.id, entries.edited.id, 'publish');
    await addItem(set.id, entries.added.id, 'publish');
    await addItem(set.id, entries.removed.id, 'unpublish');
    shipped = await shipAndWait(set.id);

    // A content-only set afterwards (its versions come from the snapshot ledger).
    await editEntry(entries.edited.id, { title: 'After again' });
    const second = await createSet('Follow-up');
    await addItem(second.id, entries.edited.id, 'publish');
    contentOnly = await shipAndWait(second.id);

    openSet = await createSet('Still open');
    expectStatus(await admin.post('/api/admin/sites', { key: 'blog', name: 'Blog' }), 201);
    blogSet = await createSet('Blog set', { [SITE_HEADER]: 'blog' });
  });

  afterAll(async () => {
    await worker.stop(500);
    await testApp.app.close();
    await rm(mediaPath, { recursive: true, force: true });
  });

  it('answers the capabilities, and says whether the token can do anything else', async () => {
    const capabilities = expectStatus(await exporter.get(`${EXPORT}/capabilities`), 200).json<{
      shapioVersion: string;
      workspace: { key: string; name: string };
      schemaVersion: string;
      snapshot: number;
      exportOnly: boolean;
    }>();
    expect(capabilities).toMatchObject({
      workspace: { key: 'default' },
      snapshot: contentOnly.shippedSnapshot,
      exportOnly: true,
    });
    expect(capabilities.shapioVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(capabilities.schemaVersion).toMatch(/^[0-9A-Za-z-]+:\d+$/);
    const broader = schemaClient(testApp.app, await tokenWith(['changes.export', 'changes.manage']));
    expect(expectStatus(await broader.get(`${EXPORT}/capabilities`), 200).json()).toMatchObject({
      exportOnly: false,
    });
    // A network token holding only changes.export still reads every workspace: not export-only (review L3).
    const exportRole = await createRole(database.current.db, 'admin', [
      { action: 'changes.export' as never, modelId: null },
    ]);
    const network = schemaClient(testApp.app, await createTokenForRole(database.current.db, exportRole));
    expect(expectStatus(await network.get(`${EXPORT}/capabilities`), 200).json()).toMatchObject({
      exportOnly: false,
    });
  });

  it('lists shipped sets only, newest first, in pages', async () => {
    const page = expectStatus(await exporter.get(`${EXPORT}/change-sets`), 200).json<{
      items: Array<{ id: string; shippedSeq: number; counts: { entries: number; schema: number } }>;
      nextCursor: string | null;
    }>();
    expect(page.items.map((item) => item.id)).toEqual([contentOnly.id, shipped.id]);
    expect(page.items[1]).toMatchObject({
      title: 'Launch',
      shippedSeq: shipped.shippedSnapshot,
      counts: { entries: 3, schema: 1 },
      promotedFrom: null,
    });
    expect(page.nextCursor).toBeNull();
    const first = expectStatus(await exporter.get(`${EXPORT}/change-sets?limit=1`), 200).json<typeof page>();
    expect(first.items.map((item) => item.id)).toEqual([contentOnly.id]);
    const second = expectStatus(
      await exporter.get(
        `${EXPORT}/change-sets?limit=1&cursor=${encodeURIComponent(first.nextCursor ?? '')}`,
      ),
      200,
    ).json<typeof page>();
    expect(second.items.map((item) => item.id)).toEqual([shipped.id]);
    expect(errorCodeOf(expectStatus(await exporter.get(`${EXPORT}/change-sets?cursor=nope`), 400))).toBe(
      'INVALID_CURSOR',
    );
  });

  it('streams the bundle of a set with a schema change, publishes, an unpublish and a media asset', async () => {
    const { records } = await bundleOf(exporter, shipped.id);
    expect(records.map((record) => record.type)).toEqual([
      'header',
      'locale',
      'definition',
      'mediaAsset',
      'entry',
      'entry',
      'entry',
      'end',
    ]);
    const header = records[0] as PromotionHeaderRecord;
    expect(header).toMatchObject({
      format: 'shapio-promotion',
      formatVersion: 1,
      upstream: { siteKey: 'default' },
      changeSet: { id: shipped.id, title: 'Launch', shippedSeq: shipped.shippedSnapshot, promotedFrom: null },
      counts: { locale: 1, definition: 1, mediaFolder: 0, mediaAsset: 1, entry: 3, entryLocale: 3 },
    });
    expect(records.at(-1)).toEqual({ type: 'end', counts: header.counts });
    expect(records[1]).toEqual({ type: 'locale', code: 'en' });

    const definition = records[2] as PromotionDefinitionRecord;
    expect(definition).toMatchObject({ id: article.definition.id, kind: 'collection', scope: 'site' });
    expect(definition.beforeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const fields = (definition.definition as { fields: Array<{ apiKey: string }> }).fields;
    expect(fields.map((field) => field.apiKey)).toEqual(['title', 'cover', 'summary']);

    const asset = records[3] as PromotionMediaAssetRecord;
    expect(asset).toMatchObject({
      id: image.id,
      filename: 'cover.png',
      mimeType: 'image/png',
      folderId: null,
    });

    const byId = new Map(
      records.filter((record) => record.type === 'entry').map((record) => [record.id, record]),
    );
    const model = resolveModelById(
      (await testApp.app.schemaRegistry.getSnapshot()).forSite(PRIMARY_SITE_ID),
      article.definition.id,
    );
    if (!model) {
      throw new Error('No article model');
    }
    const [edited] = byId.get(entries.edited.id)?.locales ?? [];
    expect(edited).toMatchObject({ locale: 'en', action: 'publish', data: { [titleId()]: 'After' } });
    expect(edited?.expectedHash).toBe(promotionContentHash(storedBefore.edited, model));
    expect(edited?.source.revisionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(edited?.source.createdAt).toEqual(expect.any(String));
    expect(byId.get(entries.edited.id)).toMatchObject({ modelId: article.definition.id, singleton: false });
    expect(byId.get(entries.added.id)?.locales).toEqual([
      expect.objectContaining({ action: 'publish', expectedHash: null }),
    ]);
    expect(byId.get(entries.removed.id)?.locales).toEqual([
      expect.objectContaining({
        action: 'unpublish',
        data: null,
        expectedHash: promotionContentHash(storedBefore.removed, model),
        source: { revisionId: null, createdAt: null },
      }),
    ]);
  });

  it('builds the same bundle every time, and a content-only set from the snapshot ledger', async () => {
    const first = await bundleOf(exporter, shipped.id);
    const again = await bundleOf(exporter, shipped.id);
    expect(again.response.body).toBe(first.response.body);

    const { records } = await bundleOf(exporter, contentOnly.id);
    expect(records.map((record) => record.type)).toEqual(['header', 'locale', 'definition', 'entry', 'end']);
    // The set changed no schema: the model its entry needs comes along as a dependency, as it is after the ship.
    expect(records[2]).toMatchObject({
      type: 'definition',
      id: article.definition.id,
      dependency: true,
      beforeHash: null,
    });
    const [locale] = (records[3] as PromotionEntryRecord).locales;
    // Expected: what the first set published.
    const launched = (
      first.records.find(
        (record) => record.type === 'entry' && record.id === entries.edited.id,
      ) as PromotionEntryRecord
    ).locales[0];
    const model = resolveModelById(
      (await testApp.app.schemaRegistry.getSnapshot()).forSite(PRIMARY_SITE_ID),
      article.definition.id,
    );
    expect(locale?.expectedHash).toBe(promotionContentHash(launched?.data ?? {}, model as never));
    expect(locale?.data).toMatchObject({ [titleId()]: 'After again' });
  });

  it('carries a pulled set’s provenance, so the next instance keeps the origin', async () => {
    const promotedFrom: PromotedFrom = {
      origin: {
        environmentName: null,
        reportedByUpstream: false,
        url: 'https://dev.example.com',
        siteKey: 'default',
        changeSetId: randomUUID(),
        title: 'Follow-up',
        shippedSeq: 3,
      },
      via: [],
      promotionId: randomUUID(),
      bundleDigest: `sha256:${'a'.repeat(64)}`,
    };
    await database.current.db
      .updateTable('change_sets')
      .set({ promoted_from: JSON.stringify(promotedFrom) })
      .where('id', '=', contentOnly.id)
      .execute();
    const [header] = (await bundleOf(exporter, contentOnly.id)).records;
    expect((header as PromotionHeaderRecord).changeSet.promotedFrom).toEqual(promotedFrom);
    const page = expectStatus(await exporter.get(`${EXPORT}/change-sets`), 200).json<{
      items: Array<{ id: string; promotedFrom: PromotedFrom | null }>;
    }>();
    expect(page.items.find((item) => item.id === contentOnly.id)?.promotedFrom).toEqual(promotedFrom);
  });

  it('serves the media files the bundle names, with checksum and size, and nothing else', async () => {
    const response = expectStatus(
      await exporter.get(`${EXPORT}/change-sets/${shipped.id}/media/${image.id}`),
      200,
    );
    const sha256 = createHash('sha256').update(response.rawPayload).digest('hex');
    expect(response.headers['shapio-content-sha256']).toBe(sha256);
    expect(Number(response.headers['content-length'])).toBe(response.rawPayload.length);
    const { records } = await bundleOf(exporter, shipped.id);
    expect(records.find((record) => record.type === 'mediaAsset')).toMatchObject({
      sha256,
      sizeBytes: response.rawPayload.length,
    });
    // An asset of the workspace that this set does not reference, one another set references, and none.
    for (const url of [
      `${EXPORT}/change-sets/${shipped.id}/media/${unusedImage.id}`,
      `${EXPORT}/change-sets/${contentOnly.id}/media/${image.id}`,
      `${EXPORT}/change-sets/${shipped.id}/media/${randomUUID()}`,
    ]) {
      expect(errorCodeOf(expectStatus(await exporter.get(url), 404))).toBe('NOT_FOUND');
    }
  });

  it('lets a credential holding only changes.export reach the export routes and nothing else', async () => {
    // One representative of every admin route group a leaked export-only token could otherwise read.
    const elsewhere = [
      '/api/admin/roles',
      '/api/admin/app-roles',
      '/api/admin/workspaces',
      '/api/admin/locales',
      '/api/admin/change-sets',
      '/api/admin/workspace/change-sets',
      '/api/preview/targets',
      '/api/admin/tokens',
      '/api/admin/content-health',
      '/api/admin/assist/status',
      '/api/admin/extensions/editors',
      '/api/admin/publishing/schedules',
      '/api/admin/deployments/runs',
      '/api/docs/openapi.json',
    ];
    const exportRoutes = [
      `${EXPORT}/capabilities`,
      `${EXPORT}/change-sets`,
      `${EXPORT}/change-sets/${shipped.id}/bundle`,
      `${EXPORT}/change-sets/${shipped.id}/media/${image.id}`,
    ];
    const exportRole = await createRole(database.current.db, 'admin', [
      { action: 'changes.export' as never, modelId: null },
    ]);
    const credentials = {
      workspace: schemaClient(testApp.app, await tokenWith(['changes.export'])),
      network: schemaClient(testApp.app, await createTokenForRole(database.current.db, exportRole)),
    };
    for (const [name, client] of Object.entries(credentials)) {
      for (const url of elsewhere) {
        const answer = await client.get(url);
        expect({ name, url, status: answer.statusCode }).toEqual({ name, url, status: 403 });
        expect(errorCodeOf(answer)).toBe('FORBIDDEN');
      }
      for (const url of exportRoutes) {
        expect({ name, url, status: (await client.get(url)).statusCode }).toEqual({ name, url, status: 200 });
      }
    }
    // changes.export with any other grant is an ordinary admin credential.
    const broader = schemaClient(testApp.app, await tokenWith(['changes.export', 'changes.manage']));
    for (const url of ['/api/admin/roles', '/api/admin/change-sets', `${EXPORT}/capabilities`]) {
      expect({ url, status: (await broader.get(url)).statusCode }).toEqual({ url, status: 200 });
    }
  });

  it('lets a person signed in with an export-only account read their session and sign out, and nothing else', async () => {
    const exportRole = await createRole(database.current.db, 'admin', [
      { action: 'changes.export' as never, modelId: null },
    ]);
    const person = await createAdmin(database.current.db, {
      roleKeys: [await roleKeyOf(database.current.db, exportRole)],
    });
    const session = await login(testApp.app, person);
    const send = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
      testApp.app.inject({ method, url, headers: session.headers, ...(payload ? { payload } : {}) });
    // `me` answers (the admin reads its CSRF token there), so the admin loads instead of failing.
    expect(expectStatus(await send('GET', '/api/admin/auth/me'), 200).json()).toMatchObject({
      user: { id: person.id },
    });
    // Everything else stays closed, the account's own settings included.
    expect(errorCodeOf(expectStatus(await send('GET', '/api/admin/roles'), 403))).toBe('FORBIDDEN');
    expect(errorCodeOf(expectStatus(await send('PATCH', '/api/admin/auth/me', { name: 'X' }), 403))).toBe(
      'FORBIDDEN',
    );
    expectStatus(await send('GET', `${EXPORT}/capabilities`), 200);
    // Signing out works, and ends the session.
    expectStatus(await send('POST', '/api/admin/auth/logout'), 204);
    expectStatus(await send('GET', '/api/admin/auth/me'), 401);
  });

  it('refuses sets that are not shipped, unknown, or of another workspace', async () => {
    const open = expectStatus(await exporter.get(`${EXPORT}/change-sets/${openSet.id}/bundle`), 409);
    expect(errorCodeOf(open)).toBe('PROMOTION_NOT_EXPORTABLE');
    expect(
      errorCodeOf(
        expectStatus(await exporter.get(`${EXPORT}/change-sets/${openSet.id}/media/${image.id}`), 409),
      ),
    ).toBe('PROMOTION_NOT_EXPORTABLE');
    expect(
      errorCodeOf(expectStatus(await exporter.get(`${EXPORT}/change-sets/${randomUUID()}/bundle`), 404)),
    ).toBe('CHANGE_SET_NOT_FOUND');
    // The blog workspace's set: not found from the default workspace (the token is bound to it)…
    expect(
      errorCodeOf(expectStatus(await exporter.get(`${EXPORT}/change-sets/${blogSet.id}/bundle`), 404)),
    ).toBe('CHANGE_SET_NOT_FOUND');
    // …and the token cannot name the blog workspace at all.
    expectStatus(
      await exporter.request({
        method: 'GET',
        url: `${EXPORT}/change-sets/${blogSet.id}/bundle`,
        headers: { [SITE_HEADER]: 'blog' },
      }),
      403,
    );
    // From the blog workspace itself it is found (and refused as open), so the 404 above was the workspace.
    const fromBlog = await admin.request({
      method: 'GET',
      url: `${EXPORT}/change-sets/${blogSet.id}/bundle`,
      headers: { [SITE_HEADER]: 'blog' },
    });
    expect(errorCodeOf(expectStatus(fromBlog, 409))).toBe('PROMOTION_NOT_EXPORTABLE');
  });

  it('refuses callers without changes.export, and the other methods', async () => {
    const editor = schemaClient(
      testApp.app,
      await createRoleToken(database.current.db, 'editor', PRIMARY_SITE_ID),
    );
    const manager = schemaClient(testApp.app, await tokenWith(['changes.manage', 'changes.ship']));
    const anonymous = schemaClient(testApp.app, undefined);
    for (const path of ['/capabilities', '/change-sets', `/change-sets/${shipped.id}/bundle`]) {
      expect(errorCodeOf(expectStatus(await editor.get(`${EXPORT}${path}`), 403))).toBe('FORBIDDEN');
      expect(errorCodeOf(expectStatus(await manager.get(`${EXPORT}${path}`), 403))).toBe('FORBIDDEN');
      expectStatus(await anonymous.get(`${EXPORT}${path}`), 401);
    }
    expectStatus(await exporter.post(`${EXPORT}/change-sets`, {}), 404);
  });

  it('ignores the token’s schema-version pin', async () => {
    const before = await bundleOf(exporter, shipped.id);
    await database.current.db
      .updateTable('api_tokens')
      .set({ pinned_schema_version: 1 })
      .where('token_hash', '=', hashToken(exportToken))
      .execute();
    const pinned = await bundleOf(exporter, shipped.id);
    expect(pinned.response.body).toBe(before.response.body);
    expectStatus(await exporter.get(`${EXPORT}/capabilities`), 200);
  });

  it('limits requests per token', async () => {
    const limited = schemaClient(testApp.app, await tokenWith(['changes.export']));
    for (let index = 0; index < PROMOTION_EXPORT_RATE_LIMITS.read.max; index += 1) {
      expectStatus(await limited.get(`${EXPORT}/capabilities`), 200);
    }
    const refused = expectStatus(await limited.get(`${EXPORT}/capabilities`), 429);
    expect(errorCodeOf(refused)).toBe('RATE_LIMITED');
    expect(refused.headers['retry-after']).toBeDefined();
    // Another token has its own allowance.
    expectStatus(await exporter.get(`${EXPORT}/capabilities`), 200);
  });

  it('refuses a set whose schema history from before 0.9.0 is missing', async () => {
    // What an upgraded instance holds: history rebuilt from the version it upgraded at, nothing earlier.
    const { db } = database.current;
    const after = (
      await db
        .selectFrom('change_sets')
        .select('schema_version_after')
        .where('id', '=', shipped.id)
        .executeTakeFirstOrThrow()
    ).schema_version_after as number;
    await db
      .deleteFrom('schema_activations')
      .where('model_id', '=', article.definition.id)
      .where('schema_version', '<', after)
      .execute();
    await db
      .updateTable('schema_activations')
      .set({ backfilled: true })
      .where('model_id', '=', article.definition.id)
      .where('schema_version', '=', after)
      .execute();
    clearLensCaches();
    clearPromotionPlanCache();
    const refused = expectStatus(await exporter.get(`${EXPORT}/change-sets/${shipped.id}/bundle`), 409);
    expect(refused.json()).toMatchObject({
      error: { code: 'PROMOTION_NOT_EXPORTABLE', message: expect.stringContaining('0.9.0') as unknown },
    });
    // The later set reads only versions the history still reaches.
    await bundleOf(exporter, contentOnly.id);
  });

  const titleId = () => article.definition.fields.find((field) => field.apiKey === 'title')?.id ?? '';
});
