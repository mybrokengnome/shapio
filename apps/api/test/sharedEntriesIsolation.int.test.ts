import { randomUUID } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SHARED_ENTRY_ERRORS } from '../src/constants/sharedEntries.js';
import { PRIMARY_SITE_ID, SITE_HEADER } from '../src/constants/sites.js';
import { createContentHooks, type LifecycleEvent } from '../src/content/hooks.js';
import { APP_ROLE_IDS } from '../src/permissions/appRoles.js';
import * as adminRolesRepository from '../src/repositories/adminRoles.js';
import type { SchemaSnapshot } from '../src/schema/snapshot.js';
import { createEntry, deleteEntry } from '../src/services/contentEntries.js';
import { publishEntry } from '../src/services/contentPublishing.js';
import { createAdmin, login, nextTestIp, type TestSession } from './helpers/adminIdentity.js';
import { APP_PASSWORD, bearer, setAuthenticatedGrants, type AppSessionBody } from './helpers/appUsers.js';
import {
  createRole,
  createSharedDefinition,
  expectStatus,
  roleKeyOf,
  runContentSchemaJobs,
  type EntryBody,
  type ModelBody,
} from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { isMysqlRun, isSqliteRun } from './helpers/dialect.js';
import { graphql, GRAPHQL_ENV } from './helpers/graphql.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { useTestDatabase } from './helpers/testDatabase.js';
import { waitFor } from './helpers/waitFor.js';

type ErrorBody = { error: { code: string; details?: Record<string, unknown> } };
type IssuesBody = { error: { code: string; details: { issues: Array<{ path: string; code: string }> } } };
type PreflightBody = {
  locales: Array<{ locale: string; ready: boolean; checks: Array<{ rule: string; severity: string }> }>;
};
type MeBody = { modelPermissions: Record<string, string[]> };

const codeOf = (response: LightMyRequestResponse) => response.json<ErrorBody>().error.code;

/**
 * Shared entries, write side: a type homed in the primary workspace (H) is
 * read-only from workspace B for every caller B has (a B token, a B app user, a B admin, a network token sent to
 * B), over REST and GraphQL; B's entries may link to H's entries of it, never to H's other entries; and H
 * cannot delete a linked entry, learning only how many entries elsewhere link to it.
 */
describe('shared entries: writes and protection', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let network: SchemaClient;
  let readerId: string;
  let author: ModelBody;
  let published: EntryBody;
  let draftOnly: EntryBody;
  let homeTag: EntryBody;

  /** A client sending these headers (auth, workspace). */
  const client = (headers: Record<string, string>) => {
    const send = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
      testApp.app.inject({
        method,
        url,
        headers,
        ...(payload === undefined ? {} : { payload: payload as object }),
      });
    return {
      headers,
      get: (url: string) => send('GET', url),
      post: (url: string, payload: unknown) => send('POST', url, payload),
      put: (url: string, payload: unknown) => send('PUT', url, payload),
      delete: (url: string) => send('DELETE', url),
    };
  };
  type Client = ReturnType<typeof client>;

  let networkOnHome: Client;
  let networkOnReader: Client;

  /** Everything about H's authors a write could change. */
  const homeState = async () => {
    const db = database.current.db;
    const modelId = author.definition.id;
    const entries = await db
      .selectFrom('entries')
      .select(['id', 'site_id', 'model_id', 'deleted_at', 'updated_at'])
      .where('model_id', '=', modelId)
      .orderBy('id')
      .execute();
    const ids = entries.map((entry) => entry.id);
    const heads = await db
      .selectFrom('entry_heads')
      .select(['entry_id', 'locale', 'state', 'version', 'revision_id', 'site_id'])
      .where('model_id', '=', modelId)
      .orderBy('entry_id')
      .orderBy('locale')
      .orderBy('state')
      .execute();
    const schedules = await db
      .selectFrom('scheduled_publications')
      .select('entry_id')
      .where('entry_id', 'in', ids)
      .execute();
    const items = await db
      .selectFrom('change_set_items')
      .select('entry_id')
      .where('entry_id', 'in', ids)
      .execute();
    return JSON.stringify({ entries, heads, schedules, items });
  };

  /** Sets or clears a type's home through the admin API (an activation of its family). */
  const setHome = async (modelId: string, homeSiteId: string | null) => {
    const current = expectStatus(await network.get(`/api/admin/models/${modelId}`), 200).json<ModelBody>();
    return network.put(`/api/admin/models/${modelId}/home`, { siteId: homeSiteId, version: current.version });
  };

  const createOn = async (site: Client, modelKey: string, data: Record<string, unknown>, publish = false) =>
    expectStatus(await site.post(`/api/admin/content/${modelKey}`, { data, publish }), 201).json<EntryBody>();

  beforeAll(async () => {
    // App users introspect too: the test reads which mutations B's schema has.
    testApp = await createTestApp(database.current, {
      schemaListen: false,
      env: { ...GRAPHQL_ENV, GRAPHQL_PUBLIC_INTROSPECTION: 'true' },
    });
    const networkToken = await createRoleToken(database.current.db);
    network = schemaClient(testApp.app, networkToken);
    networkOnHome = client({ ...bearer(networkToken), [SITE_HEADER]: 'default' });
    networkOnReader = client({ ...bearer(networkToken), [SITE_HEADER]: 'reader' });
    readerId = expectStatus(
      await network.post('/api/admin/sites', { key: 'reader', name: 'Reader' }),
      201,
    ).json<{
      id: string;
    }>().id;
    author = await createSharedDefinition(network, {
      kind: 'collection',
      apiKey: 'author',
      label: 'Author',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
    });
    const tag = await createSharedDefinition(network, {
      kind: 'collection',
      apiKey: 'tag',
      label: 'Tag',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
    });
    const post = await createSharedDefinition(network, {
      kind: 'collection',
      apiKey: 'post',
      pluralApiKey: 'posts',
      label: 'Post',
      fields: [
        { apiKey: 'title', label: 'Title', type: 'string' },
        {
          apiKey: 'author',
          label: 'Author',
          type: 'relation',
          settings: { target: author.definition.id, cardinality: 'one' },
        },
        {
          apiKey: 'tag',
          label: 'Tag',
          type: 'relation',
          settings: { target: tag.definition.id, cardinality: 'one' },
        },
        {
          apiKey: 'anything',
          label: 'Anything',
          type: 'relation',
          settings: { target: '*', cardinality: 'one' },
        },
      ],
    });
    // A kind of post, for the kind change of a post that links to a shared entry.
    await createSharedDefinition(network, {
      kind: 'collection',
      apiKey: 'feature',
      pluralApiKey: 'features',
      label: 'Feature',
      extends: post.definition.id,
      fields: [],
    });
    await runContentSchemaJobs(database.current.db);
    expectStatus(await setHome(author.definition.id, PRIMARY_SITE_ID), 200);

    published = await createOn(networkOnHome, 'author', { name: 'Published author' }, true);
    draftOnly = await createOn(networkOnHome, 'author', { name: 'Draft author' });
    homeTag = await createOn(networkOnHome, 'tag', { name: 'Home tag' });
  });

  afterAll(async () => {
    await testApp.app.close();
  });

  describe('every write from B is refused, and H is unchanged', () => {
    /** Each admin write on a home entry, as B sends it. */
    const adminWrites = (entryId: string, changeSetId: string) => [
      { name: 'create', send: (c: Client) => c.post('/api/admin/content/author', { data: { name: 'x' } }) },
      {
        name: 'update',
        send: (c: Client) =>
          c.put(`/api/admin/content/author/${entryId}`, { expectedVersion: 1, data: { name: 'x' } }),
      },
      { name: 'publish', send: (c: Client) => c.post(`/api/admin/content/author/${entryId}/publish`, {}) },
      {
        name: 'unpublish',
        send: (c: Client) => c.post(`/api/admin/content/author/${entryId}/unpublish`, {}),
      },
      {
        name: 'schedule',
        send: (c: Client) =>
          c.post('/api/admin/publishing/schedules', {
            modelKey: 'author',
            entryId,
            action: 'unpublish',
            runAt: new Date(Date.now() + 86_400_000).toISOString(),
          }),
      },
      { name: 'delete', send: (c: Client) => c.delete(`/api/admin/content/author/${entryId}`) },
      {
        name: 'restore',
        send: (c: Client) =>
          c.post(`/api/admin/content/author/${entryId}/revisions/${randomUUID()}/restore`, {
            expectedVersion: 1,
          }),
      },
      {
        name: 'duplicate',
        send: (c: Client) => c.post(`/api/admin/content/author/${entryId}/duplicate`, {}),
      },
      {
        name: 'kind change',
        send: (c: Client) =>
          c.post(`/api/admin/content/author/${entryId}/kind`, {
            targetModelKey: 'author',
            expectedVersion: 1,
          }),
      },
      {
        name: 'change-set add',
        send: (c: Client) =>
          c.post(`/api/admin/change-sets/${changeSetId}/items`, {
            modelKey: 'author',
            entryId,
            action: 'publish',
          }),
      },
    ];

    /** Each delivery write on a home entry. */
    const deliveryWrites = (entryId: string) => [
      { name: 'create', send: (c: Client) => c.post('/api/content/authors', { data: { name: 'x' } }) },
      {
        name: 'create and publish',
        send: (c: Client) => c.post('/api/content/authors', { data: { name: 'x' }, publish: true }),
      },
      {
        name: 'update',
        send: (c: Client) =>
          c.put(`/api/content/authors/${entryId}`, { expectedVersion: 1, data: { name: 'x' } }),
      },
      { name: 'delete', send: (c: Client) => c.delete(`/api/content/authors/${entryId}`) },
    ];

    const expectRefused = async (
      caller: string,
      writes: ReadonlyArray<{ name: string; send: (c: Client) => Promise<LightMyRequestResponse> }>,
      as: Client,
    ) => {
      const before = await homeState();
      for (const write of writes) {
        const response = await write.send(as);
        expect({ caller, write: write.name, status: response.statusCode, code: codeOf(response) }).toEqual({
          caller,
          write: write.name,
          status: 403,
          code: SHARED_ENTRY_ERRORS.homeOnly,
        });
        expect(await homeState()).toBe(before);
      }
    };

    const expectNoMutations = async (caller: string, headers: Record<string, string>) => {
      const before = await homeState();
      const introspection = await graphql<{
        __schema: { mutationType: { fields: Array<{ name: string }> } | null };
      }>(testApp.app, '{ __schema { mutationType { fields { name } } } }', {
        headers,
        url: '/api/graphql?site=reader',
      });
      expect(introspection.statusCode, caller).toBe(200);
      const names = introspection.body.data?.__schema.mutationType?.fields.map((field) => field.name) ?? [];
      expect(names, caller).toContain('createPost');
      for (const operation of ['create', 'update', 'delete', 'publish', 'unpublish']) {
        expect(names, caller).not.toContain(`${operation}Author`);
      }
      // A document written against another workspace's schema is refused, never run.
      for (const mutation of [
        `mutation { deleteAuthor(id: "${published.id}") }`,
        `mutation { publishAuthor(id: "${draftOnly.id}") { id } }`,
        'mutation { createAuthor(data: { name: "x" }) { id } }',
      ]) {
        const result = await graphql(testApp.app, mutation, { headers, url: '/api/graphql?site=reader' });
        expect(result.body.errors?.length, `${caller}: ${mutation}`).toBeGreaterThan(0);
        expect(result.body.data ?? null, caller).toBeNull();
      }
      expect(await homeState()).toBe(before);
    };

    it('a B workspace token', async () => {
      const token = await createRoleToken(database.current.db, 'admin', readerId);
      const onReader = client({ ...bearer(token), [SITE_HEADER]: 'reader' });
      const changeSet = expectStatus(
        await onReader.post('/api/admin/change-sets', { title: 'B set' }),
        201,
      ).json<{
        id: string;
      }>();
      await expectRefused('B token, admin API', adminWrites(published.id, changeSet.id), onReader);
      await expectRefused('B token, delivery API', deliveryWrites(published.id), onReader);
      await expectNoMutations('B token', onReader.headers);
    });

    it('a network token sent to B', async () => {
      const changeSet = expectStatus(
        await networkOnReader.post('/api/admin/change-sets', { title: 'N set' }),
        201,
      ).json<{
        id: string;
      }>();
      await expectRefused('network token on B', adminWrites(draftOnly.id, changeSet.id), networkOnReader);
      await expectRefused('network token on B, delivery', deliveryWrites(draftOnly.id), networkOnReader);
    });

    it('a B admin, whose me lists only read on the homed type', async () => {
      const [adminRole] = await adminRolesRepository.findByKeys(['admin'], database.current.db);
      const owner: TestSession = await login(testApp.app, await createAdmin(database.current.db));
      const admin = await createAdmin(database.current.db, { roleKeys: [] });
      expectStatus(
        await testApp.app.inject({
          method: 'PATCH',
          url: `/api/admin/users/${admin.id}`,
          headers: owner.headers,
          payload: { assignments: [{ roleId: adminRole?.id ?? '', siteId: readerId }] },
        }),
        200,
      );
      const session = await login(testApp.app, admin);
      const onReader = client({ ...session.headers, [SITE_HEADER]: 'reader' });
      const me = expectStatus(await onReader.get('/api/admin/auth/me'), 200).json<MeBody>();
      expect(me.modelPermissions[author.definition.id]).toEqual(['read']);
      const changeSet = expectStatus(
        await onReader.post('/api/admin/change-sets', { title: 'A set' }),
        201,
      ).json<{
        id: string;
      }>();
      await expectRefused('B admin', adminWrites(published.id, changeSet.id), onReader);

      // In the home, the same role on every workspace keeps every action.
      const home = expectStatus(await client(owner.headers).get('/api/admin/auth/me'), 200).json<MeBody>();
      expect(home.modelPermissions[author.definition.id]).toEqual(
        expect.arrayContaining(['read', 'create', 'update', 'delete', 'publish']),
      );
    });

    it('a B app user', async () => {
      expectStatus(
        await networkOnHome.put(`/api/admin/sites/${readerId}/app-roles`, {
          public: [],
          authenticated: [APP_ROLE_IDS.authenticated],
        }),
        200,
      );
      await setAuthenticatedGrants(
        database.current.db,
        (['read', 'create', 'update', 'delete', 'publish'] as const).map((action) => ({
          action,
          modelId: null,
        })),
      );
      const session = expectStatus(
        await testApp.app.inject({
          method: 'POST',
          url: '/api/app-auth/register',
          remoteAddress: nextTestIp(),
          headers: { [SITE_HEADER]: 'reader' },
          payload: { email: 'b-reader@example.com', password: APP_PASSWORD, name: 'B' },
        }),
        201,
      ).json<{ session: AppSessionBody }>().session;
      const headers = { ...bearer(session.accessToken), [SITE_HEADER]: 'reader' };
      await expectRefused('B app user', deliveryWrites(published.id), client(headers));
      await expectNoMutations('B app user', headers);
    });
  });

  /** A write refused for one relation target that reads as missing. */
  const refusedLink = async (response: LightMyRequestResponse, path: string) => {
    expect(response.statusCode).toBe(422);
    expect(response.json<IssuesBody>().error.details.issues).toEqual([
      expect.objectContaining({ path, code: 'RELATION_TARGET_MISSING' }),
    ]);
  };

  describe('links from B', () => {
    const refused = refusedLink;

    it('links to a published home entry, never to another workspace’s own entries', async () => {
      const post = await createOn(networkOnReader, 'post', { title: 'Linked', author: published.id });
      await createOn(networkOnReader, 'post', { title: 'Any linked', anything: published.id });
      // An update that does not send the relation keeps the home target (put back by the server).
      expectStatus(
        await networkOnReader.put(`/api/admin/content/post/${post.id}`, {
          expectedVersion: post.version,
          data: { title: 'Linked, edited' },
        }),
        200,
      );
      const create = (data: Record<string, unknown>) =>
        networkOnReader.post('/api/admin/content/post', { data });
      // A non-homed entry of H, named directly or through an any-entry relation, reads as missing.
      await refused(await create({ title: 'Tag elsewhere', tag: homeTag.id }), '/tag');
      await refused(await create({ title: 'Any elsewhere', anything: homeTag.id }), '/anything');
      await refused(await create({ title: 'Nothing', author: randomUUID() }), '/author');
    });

    it('adds a link only to a published home entry, and keeps one stored before the home unpublished it', async () => {
      // A home entry never published reads as missing for a new link, on create and on update, exactly like
      // an unknown ID (B cannot read it, so it cannot learn it exists).
      const create = (data: Record<string, unknown>) =>
        networkOnReader.post('/api/admin/content/post', { data });
      await refused(await create({ title: 'Draft target', author: draftOnly.id }), '/author');
      await refused(await create({ title: 'Draft target', anything: draftOnly.id }), '/anything');
      const plain = await createOn(networkOnReader, 'post', { title: 'No link yet' });
      await refused(
        await networkOnReader.put(`/api/admin/content/post/${plain.id}`, {
          expectedVersion: plain.version,
          data: { author: draftOnly.id },
        }),
        '/author',
      );
      // The same answer as an ID that exists nowhere, the ID aside.
      const issueOf = async (id: string) =>
        JSON.stringify(
          (await create({ title: 'Target', author: id })).json<IssuesBody>().error.details.issues,
        )
          .split(id)
          .join('<id>');
      expect(await issueOf(draftOnly.id)).toBe(await issueOf(randomUUID()));

      // A link stored while the target was published stays valid after the home unpublishes it.
      const target = await createOn(networkOnHome, 'author', { name: 'Unpublished later' }, true);
      const linked = await createOn(networkOnReader, 'post', { title: 'Linked early', author: target.id });
      expectStatus(await networkOnHome.post(`/api/admin/content/author/${target.id}/unpublish`, {}), 200);
      const edited = expectStatus(
        await networkOnReader.put(`/api/admin/content/post/${linked.id}`, {
          expectedVersion: linked.version,
          data: { title: 'Linked early, edited', author: target.id },
        }),
        200,
      ).json<EntryBody>();
      expect(edited.data).toMatchObject({ author: target.id });
      // The unpublished target is a warning in the publish preflight, not an error, and publishing goes ahead.
      const preflight = expectStatus(
        await networkOnReader.post(`/api/admin/content/post/${linked.id}/preflight`, {}),
        200,
      ).json<PreflightBody>();
      const checks = preflight.locales.flatMap((locale) => locale.checks);
      expect(checks).toContainEqual(
        expect.objectContaining({ rule: 'relationUnpublished', severity: 'warning' }),
      );
      expect(checks.filter((check) => check.severity === 'error')).toEqual([]);
      expectStatus(await networkOnReader.post(`/api/admin/content/post/${linked.id}/publish`, {}), 200);
    });
  });

  describe('restoring a revision that links a home entry', () => {
    it('brings back a link the home unpublished since, never one to a deleted entry', async () => {
      const target = await createOn(networkOnHome, 'author', { name: 'Restored link' }, true);
      const linked = await createOn(networkOnReader, 'post', { title: 'Old', author: target.id });
      const unlinked = expectStatus(
        await networkOnReader.put(`/api/admin/content/post/${linked.id}`, {
          expectedVersion: linked.version,
          data: { title: 'New', author: null },
        }),
        200,
      ).json<EntryBody>();
      expectStatus(await networkOnHome.post(`/api/admin/content/author/${target.id}/unpublish`, {}), 200);
      const restore = (expectedVersion: number) =>
        networkOnReader.post(`/api/admin/content/post/${linked.id}/revisions/${linked.revisionId}/restore`, {
          expectedVersion,
        });
      // The revision held the link, so it counts as stored, as in a snapshot restore.
      const restored = expectStatus(await restore(unlinked.version), 200).json<EntryBody>();
      expect(restored.data).toMatchObject({ title: 'Old', author: target.id });

      // Once the home deletes the entry (only B's draft links it), the same restore is refused.
      const cleared = expectStatus(
        await networkOnReader.put(`/api/admin/content/post/${linked.id}`, {
          expectedVersion: restored.version,
          data: { author: null },
        }),
        200,
      ).json<EntryBody>();
      expectStatus(await networkOnHome.delete(`/api/admin/content/author/${target.id}`), 204);
      await refusedLink(await restore(cleared.version), '/author');
    });
  });

  describe('delete protection in the home', () => {
    it('refuses deleting a linked home entry with counts only, per workspace for every-workspace callers', async () => {
      const linkedFromB = await createOn(networkOnHome, 'author', { name: 'Linked from B' }, true);
      // Across workspaces only published links count (a draft in B neither shows nor blocks).
      const bPost = await createOn(
        networkOnReader,
        'post',
        { title: 'Points home', author: linkedFromB.id },
        true,
      );
      await createOn(networkOnReader, 'post', { title: 'Points home too', author: linkedFromB.id }, true);
      await createOn(networkOnReader, 'post', { title: 'Draft only', author: linkedFromB.id });
      const homePost = await createOn(networkOnHome, 'post', { title: 'Home post', author: linkedFromB.id });

      const homeOnly = client({
        ...bearer(await createRoleToken(database.current.db, 'admin', PRIMARY_SITE_ID)),
        [SITE_HEADER]: 'default',
      });
      const refused = await homeOnly.delete(`/api/admin/content/author/${linkedFromB.id}`);
      expect(refused.statusCode).toBe(409);
      const details = refused.json<ErrorBody>().error.details;
      expect(details).toEqual({
        referrers: [expect.objectContaining({ entryId: homePost.id })],
        hidden: 0,
        otherWorkspaces: { entries: 2 },
      });
      // Nothing about B beyond the count: not its entries, its types, or its name.
      expect(refused.body).not.toContain(bPost.id);
      expect(refused.body).not.toContain('reader');
      expect(refused.body).not.toContain('Reader');

      const detailed = await networkOnHome.delete(`/api/admin/content/author/${linkedFromB.id}`);
      expect(detailed.statusCode).toBe(409);
      expect(detailed.json<ErrorBody>().error.details).toMatchObject({
        otherWorkspaces: {
          entries: 2,
          workspaces: [{ workspace: { key: 'reader', name: 'Reader' }, entries: 2 }],
        },
      });
      expect(detailed.body).not.toContain(bPost.id);

      // Unpublishing in the home stays allowed.
      expectStatus(await homeOnly.post(`/api/admin/content/author/${linkedFromB.id}/unpublish`, {}), 200);
    });

    it('lets the home delete an entry only B drafts link to; B then cannot publish them', async () => {
      const target = await createOn(networkOnHome, 'author', { name: 'Draft-linked' }, true);
      const draft = await createOn(networkOnReader, 'post', { title: 'Waiting draft', author: target.id });
      expectStatus(await networkOnHome.delete(`/api/admin/content/author/${target.id}`), 204);

      const publish = await networkOnReader.post(`/api/admin/content/post/${draft.id}/publish`, {});
      expect(publish.statusCode).toBe(422);
      expect(publish.json<IssuesBody>().error.details.issues).toEqual([
        expect.objectContaining({ path: '/author', code: 'RELATION_TARGET_MISSING' }),
      ]);
      // The preflight records the entry's health: a missing relation on B's entry.
      expectStatus(await networkOnReader.post(`/api/admin/content/post/${draft.id}/preflight`, {}), 200);
      const findings = expectStatus(
        await networkOnReader.get('/api/admin/content-health?rule=relationMissing&modelKey=post'),
        200,
      ).json<{ items: Array<{ entryId: string; params: Record<string, unknown> }> }>();
      expect(
        findings.items.some((item) => item.entryId === draft.id && item.params.targetEntryId === target.id),
      ).toBe(true);
    });

    it('deletes a home entry nothing links to', async () => {
      const unlinked = await createOn(networkOnHome, 'author', { name: 'Unlinked' }, true);
      expectStatus(await networkOnHome.delete(`/api/admin/content/author/${unlinked.id}`), 204);
    });
  });

  describe('B entries linking to shared entries go through every write path', () => {
    it('publishes, ships in a change set, and changes kind from B', async () => {
      const toPublish = await createOn(networkOnReader, 'post', {
        title: 'Publish me',
        author: published.id,
      });
      expectStatus(await networkOnReader.post(`/api/admin/content/post/${toPublish.id}/publish`, {}), 200);

      const toShip = await createOn(networkOnReader, 'post', { title: 'Ship me', author: published.id });
      const set = expectStatus(
        await networkOnReader.post('/api/admin/change-sets', { title: 'Linked posts' }),
        201,
      ).json<{ id: string; version: number }>();
      const withItem = expectStatus(
        await networkOnReader.post(`/api/admin/change-sets/${set.id}/items`, {
          modelKey: 'post',
          entryId: toShip.id,
          action: 'publish',
        }),
        200,
      ).json<{ version: number }>();
      const shipped = expectStatus(
        await networkOnReader.post(`/api/admin/change-sets/${set.id}/ship`, {
          expectedVersion: withItem.version,
        }),
        200,
      ).json<{ status: string; error: unknown }>();
      expect(shipped).toMatchObject({ status: 'shipped', error: null });

      const toChange = await createOn(networkOnReader, 'post', { title: 'Change me', author: published.id });
      expectStatus(
        await networkOnReader.post(`/api/admin/content/post/${toChange.id}/kind`, {
          targetModelKey: 'feature',
          expectedVersion: toChange.version,
        }),
        200,
      );
      const changed = await database.current.db
        .selectFrom('entries')
        .select('model_id')
        .where('id', '=', toChange.id)
        .executeTakeFirstOrThrow();
      expect(changed.model_id).not.toBe(author.definition.id);
      const states = await database.current.db
        .selectFrom('entry_heads')
        .select(['entry_id', 'state'])
        .where('entry_id', 'in', [toPublish.id, toShip.id])
        .where('state', '=', 'published')
        .execute();
      expect(states.map((row) => row.entry_id).sort()).toEqual([toPublish.id, toShip.id].sort());
    });
  });

  describe('who links to an entry (GET .../:id/referrers)', () => {
    type ReferrersBody = {
      referrers: Array<{
        entryId: string;
        modelId: string;
        locale: string;
        state: string;
        title: string | null;
        status: string;
      }>;
      byModel: Array<{ modelId: string; entries: number }>;
      otherWorkspaces: {
        entries: number;
        workspaces?: Array<{ workspace: { key: string; name: string }; entries: number }>;
      };
    };

    it('lists the home’s own referrers the caller may read and counts the rest, without naming them', async () => {
      const linked = await createOn(networkOnHome, 'author', { name: 'Referred' }, true);
      const fromB = await createOn(networkOnReader, 'post', { title: 'B link', author: linked.id }, true);
      await createOn(networkOnReader, 'post', { title: 'B link 2', author: linked.id }, true);
      // A draft in B is not the home's business: not counted.
      await createOn(networkOnReader, 'post', { title: 'B draft link', author: linked.id });
      const fromHome = await createOn(networkOnHome, 'post', { title: 'H link', author: linked.id });
      const url = `/api/admin/content/author/${linked.id}/referrers`;
      const postModelId = (
        await database.current.db
          .selectFrom('entries')
          .select('model_id')
          .where('id', '=', fromHome.id)
          .executeTakeFirstOrThrow()
      ).model_id;

      const homeOnly = client({
        ...bearer(await createRoleToken(database.current.db, 'admin', PRIMARY_SITE_ID)),
        [SITE_HEADER]: 'default',
      });
      const plain = expectStatus(await homeOnly.get(url), 200);
      expect(plain.json<ReferrersBody>()).toEqual({
        referrers: [
          {
            entryId: fromHome.id,
            modelId: postModelId,
            locale: 'en',
            state: 'draft',
            title: 'H link',
            status: 'draft',
          },
        ],
        byModel: [{ modelId: postModelId, entries: 1 }],
        otherWorkspaces: { entries: 2 },
      });
      expect(plain.body).not.toContain(fromB.id);
      expect(plain.body).not.toContain('reader');
      expect(plain.body).not.toContain('Reader');

      const detailed = expectStatus(await networkOnHome.get(url), 200).json<ReferrersBody>();
      expect(detailed.otherWorkspaces).toEqual({
        entries: 2,
        workspaces: [{ workspace: { key: 'reader', name: 'Reader' }, entries: 2 }],
      });
      expect(JSON.stringify(detailed)).not.toContain(fromB.id);

      // A caller who may read authors but not posts sees no post, and still the count.
      const authorReader = await createRole(database.current.db, 'admin', [
        { action: 'read', modelId: author.definition.id },
      ]);
      const narrow = client({
        ...bearer(
          await createRoleToken(
            database.current.db,
            await roleKeyOf(database.current.db, authorReader),
            PRIMARY_SITE_ID,
          ),
        ),
        [SITE_HEADER]: 'default',
      });
      expect(expectStatus(await narrow.get(url), 200).json<ReferrersBody>()).toEqual({
        referrers: [],
        byModel: [],
        otherWorkspaces: { entries: 2 },
      });

      // The entry is the home's: from B it is not found, and a caller who may not read authors is refused.
      expectStatus(await networkOnReader.get(url), 404);
      const nothing = await createRole(database.current.db, 'admin', []);
      const none = client({
        ...bearer(
          await createRoleToken(
            database.current.db,
            await roleKeyOf(database.current.db, nothing),
            PRIMARY_SITE_ID,
          ),
        ),
        [SITE_HEADER]: 'default',
      });
      expect((await none.get(url)).statusCode).toBe(403);
    });
  });

  describe('B writing a link while the home clears its home or deletes the entry (races)', () => {
    /** A homed `<name>` in H with one published entry, and a shared `<name>Note` that links to it. */
    const homedPair = async (name: string) => {
      const homed = await createSharedDefinition(network, {
        kind: 'collection',
        apiKey: name,
        label: name,
        fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
      });
      await createSharedDefinition(network, {
        kind: 'collection',
        apiKey: `${name}Note`,
        label: `${name} note`,
        fields: [
          { apiKey: 'title', label: 'Title', type: 'string' },
          {
            apiKey: 'target',
            label: 'Target',
            type: 'relation',
            settings: { target: homed.definition.id, cardinality: 'one' },
          },
        ],
      });
      await runContentSchemaJobs(database.current.db);
      expectStatus(await setHome(homed.definition.id, PRIMARY_SITE_ID), 200);
      const entry = await createOn(networkOnHome, name, { name: 'In the home' }, true);
      return { homed, entry };
    };

    /** A content context on a workspace, with these hooks, over the snapshot given (the current one by default). */
    const contextOn = async (
      site: { id: string; key: string },
      hooks = createContentHooks(),
      snapshot?: SchemaSnapshot,
    ) => ({
      db: database.current.db,
      snapshot: snapshot ?? (await testApp.app.schemaRegistry.getSnapshot()).forSite(site.id),
      permissions: testApp.app.permissions,
      actor: testApp.principalFactory.system('test'),
      site,
      hooks,
    });
    const reader = () => ({ id: readerId, key: 'reader' });
    const home = { id: PRIMARY_SITE_ID, key: 'default' };

    /** Hooks that hold a write at `event` (inside its transaction) until the test releases it. */
    const pausedAt = (event: LifecycleEvent) => {
      const hooks = createContentHooks();
      let reached!: () => void;
      const atHook = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      hooks.on(event, async () => {
        reached();
        await released;
      });
      return { hooks, atHook, release };
    };

    /**
     * Whether a statement of this test's database waits for a lock right now. MySQL: a statement matching one
     * of `mysqlStatements` still running (an advisory lock is a row of `advisory_locks` there). SQLite runs one
     * write at a time, so the other side simply runs after.
     */
    const someoneWaits =
      (...mysqlStatements: string[]) =>
      async () => {
        if (isSqliteRun()) {
          return true;
        }
        const matches = sql.join(
          mysqlStatements.map((statement) => sql`info like ${statement}`),
          sql` or `,
        );
        const query = isMysqlRun()
          ? sql<{ n: number | string }>`select count(*) as n from information_schema.processlist
            where db = database() and command = 'Query' and id <> connection_id() and (${matches})`
          : sql<{ n: number | string }>`select count(*) as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`;
        return Number((await query.execute(database.current.db)).rows[0]?.n ?? 0) > 0;
      };

    it('a clear that starts while a link is being published waits for it, then is refused', async () => {
      const { homed, entry } = await homedPair('speaker');
      // The link is published but not committed when the hook runs; the clear, started from outside the write's
      // transaction, passes its first check and waits for the lock the write holds.
      const paused = pausedAt('afterCreate');
      const writing = createEntry(await contextOn(reader(), paused.hooks), 'speakerNote', {
        data: { title: 'Linked while clearing', target: entry.id },
        publish: true,
      });
      await paused.atHook;
      const clearing = setHome(homed.definition.id, null);
      await waitFor(someoneWaits('insert into advisory_locks%'), {
        description: 'the clear to wait for the link write',
      });
      paused.release();
      await writing;
      const cleared = await clearing;
      expect(cleared.statusCode).toBe(409);
      expect(cleared.json<ErrorBody>().error).toMatchObject({
        code: 'HOME_IN_USE',
        details: { reason: 'linkedFromElsewhere', entries: 1 },
      });
      const still = expectStatus(await network.get(`/api/admin/models/${homed.definition.id}`), 200).json<{
        home: { siteId: string } | null;
      }>();
      expect(still.home?.siteId).toBe(PRIMARY_SITE_ID);
    });

    it('a draft link in B does not hold back clearing the home', async () => {
      const { homed, entry } = await homedPair('panelist');
      await createOn(networkOnReader, 'panelistNote', { title: 'Draft link', target: entry.id });
      expectStatus(await setHome(homed.definition.id, null), 200);
    });

    it('a home delete that starts while B publishes a link waits for it, then is refused', async () => {
      const { entry } = await homedPair('mentor');
      const paused = pausedAt('afterCreate');
      const writing = createEntry(await contextOn(reader(), paused.hooks), 'mentorNote', {
        data: { title: 'Linked while deleting', target: entry.id },
        publish: true,
      });
      await paused.atHook;
      const deleting = networkOnHome.delete(`/api/admin/content/mentor/${entry.id}`);
      // The delete waits for the link lock first, before it locks the entry's row.
      await waitFor(someoneWaits('insert into advisory_locks%'), {
        description: 'the delete to wait for the link write',
      });
      paused.release();
      await writing;
      const refused = await deleting;
      expect(refused.statusCode).toBe(409);
      expect(refused.json<ErrorBody>().error).toMatchObject({
        code: 'ENTRY_REFERENCED',
        details: { otherWorkspaces: { entries: 1 } },
      });
    });

    it('a B link that starts while the home deletes the entry waits, then reads it as deleted', async () => {
      const { entry } = await homedPair('judge');
      // The home's delete has passed its link check and holds the entry when the hook runs.
      const paused = pausedAt('beforeDelete');
      const deleting = deleteEntry(await contextOn(home, paused.hooks), 'judge', entry.id);
      await paused.atHook;
      const linking = networkOnReader.post('/api/admin/content/judgeNote', {
        data: { title: 'Linked while deleted', target: entry.id },
        publish: true,
      });
      // On the entry's row (its draft's link) or on the link lock, whichever it reaches first.
      await waitFor(
        someoneWaits('insert into `relation_edges`%', '%from advisory_locks%', 'insert into advisory_locks%'),
        {
          description: 'the link write to wait for the delete',
        },
      );
      paused.release();
      await deleting;
      const refused = await linking;
      expect(refused.statusCode).toBe(422);
      expect(refused.json<IssuesBody>().error.details.issues).toEqual([
        expect.objectContaining({ path: '/target', code: 'RELATION_TARGET_MISSING' }),
      ]);
    });

    it('the home edits and publishes while B publishes a link to the entry; its delete waits, then is refused', async () => {
      const { entry } = await homedPair('coach');
      const note = await createOn(networkOnReader, 'coachNote', { title: 'Draft link', target: entry.id });
      // B's publish holds the link lock on the home entry (checked, not yet committed) when the hook runs.
      // SQLite runs one write at a time: there B's publish simply goes first.
      const paused = isSqliteRun() ? undefined : pausedAt('beforePublish');
      const publishing = publishEntry(
        await contextOn(reader(), paused?.hooks ?? createContentHooks()),
        'coachNote',
        note.id,
        {},
      );
      await (paused?.atHook ?? publishing);
      // The home's own writes of the entry never wait for B's transaction.
      const edited = expectStatus(
        await networkOnHome.put(`/api/admin/content/coach/${entry.id}`, {
          expectedVersion: entry.version,
          data: { name: 'Edited while B publishes' },
        }),
        200,
      ).json<EntryBody>();
      expect(edited.status).not.toBe('published');
      expectStatus(await networkOnHome.post(`/api/admin/content/coach/${entry.id}/publish`, {}), 200);
      // Its delete waits for B's link, then counts it.
      const deleting = networkOnHome.delete(`/api/admin/content/coach/${entry.id}`);
      await waitFor(someoneWaits('insert into advisory_locks%'), {
        description: 'the delete to wait for the link publish',
      });
      paused?.release();
      await publishing;
      const refused = await deleting;
      expect(refused.statusCode).toBe(409);
      expect(refused.json<ErrorBody>().error).toMatchObject({
        code: 'ENTRY_REFERENCED',
        details: { otherWorkspaces: { entries: 1 } },
      });
    });

    it('the home edits and publishes an entry while a large ship in B that links it is still open', async () => {
      const { entry } = await homedPair('venue');
      const count = 40;
      const notes: EntryBody[] = [];
      for (let index = 0; index < count; index += 1) {
        notes.push(await createOn(networkOnReader, 'venueNote', { title: `Gig ${index}`, target: entry.id }));
      }
      const set = expectStatus(
        await networkOnReader.post('/api/admin/change-sets', { title: 'Tour' }),
        201,
      ).json<{ id: string; version: number }>();
      let version = set.version;
      for (const note of notes) {
        version = expectStatus(
          await networkOnReader.post(`/api/admin/change-sets/${set.id}/items`, {
            modelKey: 'venueNote',
            entryId: note.id,
            action: 'publish',
          }),
          200,
        ).json<{ version: number }>().version;
      }
      const shipping = () =>
        networkOnReader.post(`/api/admin/change-sets/${set.id}/ship`, { expectedVersion: version });
      /** A home write, failed if it does not finish within the bound while the ship is open. */
      const bounded = async (write: Promise<LightMyRequestResponse>) => {
        const started = Date.now();
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<'late'>((resolve) => {
          timer = setTimeout(() => resolve('late'), 1000);
        });
        const answer = await Promise.race([write, late]);
        clearTimeout(timer);
        expect(answer, `a home write waited ${Date.now() - started} ms for B's ship`).not.toBe('late');
        return write;
      };
      let shipped: LightMyRequestResponse;
      let edited: LightMyRequestResponse;
      let published: LightMyRequestResponse;
      const editHome = () =>
        networkOnHome.put(`/api/admin/content/venue/${entry.id}`, {
          expectedVersion: entry.version,
          data: { name: 'Edited during the ship' },
        });
      const publishHome = () => networkOnHome.post(`/api/admin/content/venue/${entry.id}/publish`, {});
      if (isSqliteRun()) {
        // SQLite runs one write at a time: the home's writes simply follow the ship.
        shipped = await shipping();
        edited = await editHome();
        published = await publishHome();
      } else {
        // The ship has written every link but the last when it pauses, inside its one transaction.
        const ours = new Set(notes.map((note) => note.id));
        let seen = 0;
        let reached!: () => void;
        const atLast = new Promise<void>((resolve) => {
          reached = resolve;
        });
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        const stop = testApp.app.contentHooks.on('beforePublish', async ({ entryId }) => {
          if (ours.has(entryId) && (seen += 1) === count) {
            reached();
            await released;
          }
        });
        try {
          const ship = shipping();
          await atLast;
          try {
            edited = await bounded(editHome());
            published = await bounded(publishHome());
          } finally {
            release();
          }
          shipped = await ship;
        } finally {
          stop();
        }
      }
      expectStatus(edited, 200);
      expectStatus(published, 200);
      expect(expectStatus(shipped, 200).json<{ status: string }>().status).toBe('shipped');
      const links = await database.current.db
        .selectFrom('relation_edges')
        .select('source_entry_id')
        .where('target_entry_id', '=', entry.id)
        .where('state', '=', 'published')
        .execute();
      expect(links.length).toBe(count);
    });

    it('two homes publishing links to each other never fail with a server error', async () => {
      // `ring` is homed in B and `bell` in H; each links to the other's entry, and both publish at once.
      const linking = (apiKey: string) =>
        createSharedDefinition(network, {
          kind: 'collection',
          apiKey,
          label: apiKey,
          fields: [
            { apiKey: 'name', label: 'Name', type: 'string' },
            {
              apiKey: 'other',
              label: 'Other',
              type: 'relation',
              settings: { target: '*', cardinality: 'one' },
            },
          ],
        });
      const ring = await linking('ring');
      const bell = await linking('bell');
      await runContentSchemaJobs(database.current.db);
      expectStatus(await setHome(ring.definition.id, readerId), 200);
      expectStatus(await setHome(bell.definition.id, PRIMARY_SITE_ID), 200);
      const ringEntry = await createOn(networkOnReader, 'ring', { name: 'Ring' }, true);
      const bellEntry = await createOn(networkOnHome, 'bell', { name: 'Bell' }, true);
      // Each draft adds a link to the other's published entry; publishing writes both links.
      for (const [site, modelKey, own, other] of [
        [networkOnReader, 'ring', ringEntry, bellEntry],
        [networkOnHome, 'bell', bellEntry, ringEntry],
      ] as const) {
        expectStatus(
          await site.put(`/api/admin/content/${modelKey}/${own.id}`, {
            expectedVersion: own.version,
            data: { other: other.id },
          }),
          200,
        );
      }
      const publishBoth = () =>
        Promise.all([
          networkOnReader.post(`/api/admin/content/ring/${ringEntry.id}/publish`, {}),
          networkOnHome.post(`/api/admin/content/bell/${bellEntry.id}/publish`, {}),
        ]);
      let responses: LightMyRequestResponse[];
      if (isSqliteRun()) {
        // SQLite runs one write at a time: no interleaving to set up.
        responses = await publishBoth();
      } else {
        // Both hold their own entry and have checked their link when they meet, then write the links.
        const pausing = new Set([ringEntry.id, bellEntry.id]);
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let arrived = 0;
        let bothArrived!: () => void;
        const met = new Promise<void>((resolve) => {
          bothArrived = resolve;
        });
        const stop = testApp.app.contentHooks.on('beforePublish', async ({ entryId }) => {
          if (!pausing.has(entryId)) {
            return;
          }
          pausing.delete(entryId);
          arrived += 1;
          if (arrived === 2) {
            bothArrived();
          }
          await released;
        });
        try {
          const publishing = publishBoth();
          await met;
          release();
          responses = await publishing;
        } finally {
          stop();
        }
      }
      // Neither waits for the other's entry (a link takes no lock on its target's row), and should the database
      // still break a deadlock, the server retries the write once; a loser of the retry too is a 409 to send
      // again, never a 500.
      const failed = responses.filter((response) => response.statusCode !== 200);
      expect(failed.length).toBeLessThanOrEqual(1);
      for (const response of failed) {
        expect(response.statusCode).toBe(409);
        expect(response.json<{ error: { code: string; message: string } }>().error).toEqual({
          code: 'LOCK_CONFLICT',
          message: 'Someone else was saving at the same time. Try again.',
        });
      }
      if (!isMysqlRun()) {
        expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
      }
    });

    it('a link validated before a clear committed is refused at write time', async () => {
      const { homed, entry } = await homedPair('host');
      const stale = (await testApp.app.schemaRegistry.getSnapshot()).forSite(readerId);
      expectStatus(await setHome(homed.definition.id, null), 200);
      await expect(
        createEntry(await contextOn(reader(), createContentHooks(), stale), 'hostNote', {
          data: { title: 'Too late', target: entry.id },
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'SCHEMA_CHANGED' });
      const notes = await database.current.db
        .selectFrom('relation_edges')
        .select('source_entry_id')
        .where('target_entry_id', '=', entry.id)
        .execute();
      expect(notes).toEqual([]);
    });
  });
});
