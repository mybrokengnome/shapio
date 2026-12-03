import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SHARED_ENTRIES_FAN_OUT_JOB } from '../src/constants/sharedEntries.js';
import { PRIMARY_SITE_ID, SITE_HEADER } from '../src/constants/sites.js';
import * as entriesRepository from '../src/repositories/entries.js';
import * as sharedEntriesRepository from '../src/repositories/sharedEntries.js';
import type { SchemaServiceContext } from '../src/services/schemaAccess.js';
import { changeHome } from '../src/services/schemaHome.js';
import { expectStatus, type EntryBody, type ModelBody } from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { useTestDatabase } from './helpers/testDatabase.js';

type HomeView = { siteId: string; key: string; name: string } | null;
type DefinitionBody = ModelBody & { home: HomeView };
type HomeBody = {
  status: 'activated' | 'unchanged';
  definitionId: string;
  home: HomeView;
  version: number;
  schemaVersion: number;
};
type ErrorBody = { error: { code: string; details?: Record<string, unknown> } };
type Site = { id: string; key: string; name: string };

const errorOf = (response: LightMyRequestResponse) => response.json<ErrorBody>().error;

const collection = (apiKey: string, extra: Record<string, unknown> = {}) => ({
  kind: 'collection',
  apiKey,
  label: apiKey,
  fields: [{ apiKey: 'title', label: 'Title', type: 'string' }],
  ...extra,
});

/**
 * Setting a home workspace (plan shared-content, D1): `PUT /api/admin/models/:id/home` as a schema activation,
 * its refusals (with and without the every-workspace detail), the family following its root, entries refused
 * outside the home, the audit and activation history rows, the fan-out it queues, and a workspace that is a
 * home refusing to be deleted.
 */
describe('setting a home workspace', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let network: SchemaClient;
  let siteB: Site;
  let primary: Site;

  const on = (siteKey: string) => {
    const headers = { [SITE_HEADER]: siteKey };
    return {
      get: (url: string) => network.request({ method: 'GET', url, headers }),
      post: (url: string, payload: unknown) =>
        network.request({ method: 'POST', url, payload: payload as object, headers }),
      put: (url: string, payload: unknown) =>
        network.request({ method: 'PUT', url, payload: payload as object, headers }),
      delete: (url: string) => network.request({ method: 'DELETE', url, headers }),
    };
  };
  const onA = on('default');
  const onB = on('b');
  type SiteClient = ReturnType<typeof on>;

  const create = async (
    site: SiteClient,
    definition: Record<string, unknown>,
    options: { scope?: 'network' | 'site'; kind?: 'models' | 'components' | 'interfaces' } = {},
  ): Promise<DefinitionBody> => {
    const kind = options.kind ?? 'models';
    const created = expectStatus(
      await site.post(`/api/admin/${kind}`, {
        definition,
        ...(options.scope ? { scope: options.scope } : {}),
      }),
      201,
    ).json<{ definitionId: string }>();
    return expectStatus(
      await site.get(`/api/admin/${kind}/${created.definitionId}`),
      200,
    ).json<DefinitionBody>();
  };
  const getModel = async (site: SiteClient, id: string) =>
    expectStatus(await site.get(`/api/admin/models/${id}`), 200).json<DefinitionBody>();
  const setHome = (
    site: SiteClient,
    model: { definition: { id: string }; version: number },
    siteId: string | null,
  ) => site.put(`/api/admin/models/${model.definition.id}/home`, { siteId, version: model.version });
  const createEntry = async (site: SiteClient, modelKey: string, title: string) =>
    expectStatus(
      await site.post(`/api/admin/content/${modelKey}`, { data: { title } }),
      201,
    ).json<EntryBody>();
  const deleteEntry = async (site: SiteClient, modelKey: string, id: string) =>
    expectStatus(await site.delete(`/api/admin/content/${modelKey}/${id}`), 204);

  /** The service as a caller that does not see every workspace (only the API route's guards admit others). */
  const changeHomeWithoutDetail = async (model: DefinitionBody, homeSiteId: string | null) => {
    const context: SchemaServiceContext = {
      db: database.current.db,
      snapshot: (await testApp.app.schemaRegistry.getSnapshot()).forSite(PRIMARY_SITE_ID),
      ports: testApp.app.schemaContent,
      permissions: testApp.app.permissions,
      actor: { kind: 'system', component: 'test' },
    };
    return changeHome(context, { id: model.definition.id, homeSiteId, expectedVersion: model.version });
  };
  const thrownBy = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch (error) {
      return error as { statusCode: number; code: string; details?: Record<string, unknown> };
    }
    throw new Error('expected the home change to be refused');
  };

  /** Forced fan-out runs queued for a home (their payload carries `force`). */
  const forcedRunsOf = async (homeSiteId: string) => {
    const jobs = await database.current.db
      .selectFrom('jobs')
      .select(['payload'])
      .where('type', '=', SHARED_ENTRIES_FAN_OUT_JOB)
      .execute();
    return jobs
      .map(
        (job) =>
          (typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload) as {
            homeSiteId?: string;
            force?: unknown;
          },
      )
      .filter((payload) => payload.homeSiteId === homeSiteId && payload.force !== undefined).length;
  };

  beforeAll(async () => {
    testApp = await createTestApp(database.current, { schemaListen: false });
    network = schemaClient(testApp.app, await createRoleToken(database.current.db));
    siteB = expectStatus(await onA.post('/api/admin/sites', { key: 'b', name: 'Site B' }), 201).json<Site>();
    primary = await database.current.db
      .selectFrom('sites')
      .select(['id', 'key', 'name'])
      .where('id', '=', PRIMARY_SITE_ID)
      .executeTakeFirstOrThrow();
  });

  afterAll(async () => {
    await testApp.app.close();
  });

  describe('a family with a home', () => {
    let author: DefinitionBody;
    let guest: DefinitionBody;

    beforeAll(async () => {
      author = await create(onA, collection('author', { pluralApiKey: 'authors' }), { scope: 'network' });
      guest = await create(
        onA,
        collection('guestAuthor', {
          pluralApiKey: 'guests',
          extends: author.definition.id,
          fields: [{ apiKey: 'blog', label: 'Blog', type: 'string' }],
        }),
        { scope: 'network' },
      );
      await createEntry(onA, 'author', 'Ada');
    });

    it('sets the home as an activation of the whole family, with audit, history, and a forced fan-out', async () => {
      const before = await getModel(onA, author.definition.id);
      expect(before.home).toBeNull();
      const set = expectStatus(await setHome(onA, before, PRIMARY_SITE_ID), 200).json<HomeBody>();
      expect(set).toMatchObject({
        status: 'activated',
        definitionId: author.definition.id,
        home: { siteId: PRIMARY_SITE_ID, key: primary.key, name: primary.name },
        version: before.version + 1,
      });

      // Every workspace's view carries the home; a kind shows its root's, and took a new revision with it.
      const fromB = await getModel(onB, author.definition.id);
      expect(fromB.home).toEqual({ siteId: PRIMARY_SITE_ID, key: primary.key, name: primary.name });
      const guestNow = await getModel(onB, guest.definition.id);
      expect(guestNow.home).toEqual(fromB.home);
      expect(guestNow.version).toBe(guest.version + 1);
      const listed = expectStatus(await onB.get('/api/admin/models'), 200).json<{
        items: DefinitionBody[];
      }>();
      expect(listed.items.find((item) => item.definition.id === author.definition.id)?.home?.siteId).toBe(
        PRIMARY_SITE_ID,
      );

      const audit = await database.current.db
        .selectFrom('audit_events')
        .select(['metadata'])
        .where('action', '=', 'schema.home')
        .where('target_id', '=', author.definition.id)
        .executeTakeFirstOrThrow();
      expect(audit.metadata).toMatchObject({
        apiKey: 'author',
        from: null,
        to: { siteId: PRIMARY_SITE_ID },
        schemaVersion: set.schemaVersion,
        family: [author.definition.id, guest.definition.id],
      });

      const history = await database.current.db
        .selectFrom('schema_activations')
        .select(['model_id', 'home_site_id', 'site_id'])
        .where('schema_version', '=', set.schemaVersion)
        .orderBy('model_id')
        .execute();
      expect(history).toEqual(
        expect.arrayContaining([
          { model_id: author.definition.id, home_site_id: PRIMARY_SITE_ID, site_id: null },
          // The home is stored on the root only; a kind's is resolved through it.
          { model_id: guest.definition.id, home_site_id: null, site_id: null },
        ]),
      );
      expect(history).toHaveLength(2);

      const events = await database.current.db
        .selectFrom('outbox_events')
        .select(['site_id'])
        .where('aggregate_id', '=', author.definition.id)
        .where('type', '=', 'schema.activated')
        .execute();
      expect(events.at(-1)?.site_id).toBeNull();

      expect(
        await sharedEntriesRepository.findFanOutState(PRIMARY_SITE_ID, database.current.db),
      ).toBeDefined();
      expect(await forcedRunsOf(PRIMARY_SITE_ID)).toBe(1);

      // The same home again changes nothing.
      const again = expectStatus(
        await setHome(onA, await getModel(onA, author.definition.id), PRIMARY_SITE_ID),
        200,
      );
      expect(again.json<HomeBody>()).toMatchObject({ status: 'unchanged', version: set.version });
    });

    it('creates entries of the family only in the home', async () => {
      await createEntry(onA, 'guestAuthor', 'Grace');
      for (const modelKey of ['author', 'guestAuthor']) {
        const refused = await onB.post(`/api/admin/content/${modelKey}`, { data: { title: 'Elsewhere' } });
        // The model-level guard answers before any lookup or write.
        expect(refused.statusCode).toBe(403);
        expect(errorOf(refused).code).toBe('SHARED_ENTRY_HOME_ONLY');
      }
      // The insert guard on its own: no entry of a homed type can land outside its home.
      await expect(
        entriesRepository.insert(
          {
            siteId: siteB.id,
            modelId: author.definition.id,
            rootModelId: author.definition.id,
            ownerAppUserId: null,
            createdByAdminId: null,
          },
          database.current.db,
        ),
      ).rejects.toThrow();
      const outside = await database.current.db
        .selectFrom('entries')
        .select('id')
        .where('site_id', '=', siteB.id)
        .where('model_id', 'in', [author.definition.id, guest.definition.id])
        .execute();
      expect(outside).toEqual([]);
    });

    it('refuses a home on a kind, a scope change while homed, a stale version, and an unknown workspace', async () => {
      const current = await getModel(onA, guest.definition.id);
      const onKind = await setHome(onA, current, siteB.id);
      expect(onKind.statusCode).toBe(400);
      expect(errorOf(onKind).code).toBe('HOME_NOT_ALLOWED');

      const root = await getModel(onA, author.definition.id);
      const scope = await onA.put(`/api/admin/models/${root.definition.id}/scope`, {
        scope: 'site',
        siteId: PRIMARY_SITE_ID,
        version: root.version,
      });
      expect(scope.statusCode).toBe(422);
      expect(errorOf(scope).code).toBe('SCHEMA_INVALID');
      expect(JSON.stringify(errorOf(scope).details)).toContain('HOME_REQUIRES_SHARED');

      const stale = await setHome(onA, { ...root, version: root.version - 1 }, null);
      expect(stale.statusCode).toBe(409);
      expect(errorOf(stale).code).toBe('SCHEMA_VERSION_CONFLICT');

      const unknown = await setHome(onA, root, '00000000-0000-4000-8000-0000000000ff');
      expect(unknown.statusCode).toBe(404);
      expect(errorOf(unknown).code).toBe('SITE_NOT_FOUND');
    });

    it('refuses a move while the old home still holds entries', async () => {
      const root = await getModel(onA, author.definition.id);
      const refused = await setHome(onA, root, siteB.id);
      expect(refused.statusCode).toBe(409);
      expect(errorOf(refused)).toMatchObject({
        code: 'HOME_IN_USE',
        details: {
          reason: 'entriesElsewhere',
          entries: 2,
          sites: [{ siteId: PRIMARY_SITE_ID, key: primary.key, entries: 2 }],
        },
      });
      const plain = await thrownBy(changeHomeWithoutDetail(root, siteB.id));
      expect(plain).toMatchObject({
        statusCode: 409,
        code: 'HOME_IN_USE',
        details: { reason: 'entriesElsewhere', entries: 2 },
      });
      expect(plain.details).not.toHaveProperty('sites');
    });

    it('refuses to clear the home while entries of another workspace link to its entries', async () => {
      const ada = await database.current.db
        .selectFrom('entries')
        .select('id')
        .where('model_id', '=', author.definition.id)
        .where('site_id', '=', PRIMARY_SITE_ID)
        .executeTakeFirstOrThrow();
      await create(onB, {
        kind: 'collection',
        apiKey: 'post',
        label: 'Post',
        fields: [
          { apiKey: 'title', label: 'Title', type: 'string' },
          {
            apiKey: 'author',
            label: 'Author',
            type: 'relation',
            settings: { target: author.definition.id, cardinality: 'one' },
          },
        ],
      });
      // B links its post to the home's entry through the API and publishes it (plan shared-content, D8): across
      // workspaces only published links hold a home back, and B may only add a link to a published entry.
      expectStatus(await onA.post(`/api/admin/content/author/${ada.id}/publish`, {}), 200);
      const onBPost = expectStatus(
        await onB.post('/api/admin/content/post', {
          data: { title: 'Hello', author: ada.id },
          publish: true,
        }),
        201,
      ).json<EntryBody>();

      const root = await getModel(onA, author.definition.id);
      const refused = await setHome(onA, root, null);
      expect(refused.statusCode).toBe(409);
      expect(errorOf(refused)).toMatchObject({
        code: 'HOME_IN_USE',
        details: {
          reason: 'linkedFromElsewhere',
          entries: 1,
          sites: [{ siteId: siteB.id, key: 'b', entries: 1 }],
        },
      });
      const plain = await thrownBy(changeHomeWithoutDetail(root, null));
      expect(plain).toMatchObject({
        code: 'HOME_IN_USE',
        details: { reason: 'linkedFromElsewhere', entries: 1 },
      });
      expect(plain.details).not.toHaveProperty('sites');

      await deleteEntry(onB, 'post', onBPost.id);
      const cleared = expectStatus(await setHome(onA, root, null), 200).json<HomeBody>();
      expect(cleared).toMatchObject({ status: 'activated', home: null, version: root.version + 1 });
      expect((await getModel(onB, guest.definition.id)).home).toBeNull();
      const history = await database.current.db
        .selectFrom('schema_activations')
        .select(['home_site_id'])
        .where('schema_version', '=', cleared.schemaVersion)
        .where('model_id', '=', author.definition.id)
        .executeTakeFirstOrThrow();
      expect(history.home_site_id).toBeNull();
      // The old home's readers are numbered again by a forced run, which then drops its state.
      expect(await forcedRunsOf(PRIMARY_SITE_ID)).toBe(2);
      // Entries are per workspace again.
      await createEntry(onB, 'author', 'Back in B');
    });
  });

  describe('refusals', () => {
    it('refuses a home while another workspace holds entries of the type', async () => {
      const tag = await create(onA, collection('tag'), { scope: 'network' });
      const elsewhere = await createEntry(onB, 'tag', 'b tag');
      const refused = await setHome(onA, tag, PRIMARY_SITE_ID);
      expect(refused.statusCode).toBe(409);
      expect(errorOf(refused)).toMatchObject({
        code: 'HOME_IN_USE',
        details: {
          reason: 'entriesElsewhere',
          entries: 1,
          sites: [{ siteId: siteB.id, key: 'b', entries: 1 }],
        },
      });
      const plain = await thrownBy(changeHomeWithoutDetail(tag, PRIMARY_SITE_ID));
      expect(plain).toMatchObject({
        code: 'HOME_IN_USE',
        details: { reason: 'entriesElsewhere', entries: 1 },
      });
      expect(plain.details).not.toHaveProperty('sites');

      // The entries in the new home become its shared entries; once none are elsewhere, the home is set.
      await deleteEntry(onB, 'tag', elsewhere.id);
      expectStatus(await setHome(onA, tag, siteB.id), 200);
    });

    it('refuses a home on a workspace definition, a component, and an interface', async () => {
      const own = await create(onB, collection('note'));
      const onOwn = await setHome(onB, own, siteB.id);
      expect(onOwn.statusCode).toBe(400);
      expect(errorOf(onOwn).code).toBe('HOME_NOT_ALLOWED');

      const component = await create(
        onA,
        {
          kind: 'component',
          apiKey: 'hero',
          label: 'Hero',
          fields: [{ apiKey: 'heading', label: 'Heading', type: 'string' }],
        },
        { scope: 'network', kind: 'components' },
      );
      const onComponent = await setHome(onA, component, PRIMARY_SITE_ID);
      expect(onComponent.statusCode).toBe(400);
      expect(errorOf(onComponent).code).toBe('HOME_NOT_ALLOWED');

      const contract = await create(
        onA,
        {
          kind: 'interface',
          apiKey: 'featurable',
          label: 'Featurable',
          fields: [{ apiKey: 'title', label: 'Title', type: 'string' }],
        },
        { scope: 'network', kind: 'interfaces' },
      );
      const onInterface = await setHome(onA, contract, PRIMARY_SITE_ID);
      expect(onInterface.statusCode).toBe(400);
      expect(errorOf(onInterface).code).toBe('HOME_NOT_ALLOWED');
    });
  });

  describe('moving and workspace delete', () => {
    it('moves an empty type, and keeps a home workspace from being deleted until it is no home', async () => {
      const siteC = expectStatus(
        await onA.post('/api/admin/sites', { key: 'c', name: 'Site C' }),
        201,
      ).json<Site>();
      const topic = await create(onA, collection('topic'), { scope: 'network' });
      const homed = expectStatus(await setHome(onA, topic, PRIMARY_SITE_ID), 200).json<HomeBody>();
      const moved = expectStatus(
        await setHome(onA, { definition: topic.definition, version: homed.version }, siteC.id),
        200,
      ).json<HomeBody>();
      expect(moved.home).toEqual({ siteId: siteC.id, key: 'c', name: 'Site C' });
      expect(await sharedEntriesRepository.findFanOutState(siteC.id, database.current.db)).toBeDefined();
      expect(await forcedRunsOf(siteC.id)).toBe(1);
      const audit = await database.current.db
        .selectFrom('audit_events')
        .select(['metadata'])
        .where('action', '=', 'schema.home')
        .where('target_id', '=', topic.definition.id)
        .orderBy('seq', 'desc')
        .executeTakeFirstOrThrow();
      expect(audit.metadata).toMatchObject({ from: { siteId: PRIMARY_SITE_ID }, to: { siteId: siteC.id } });

      const refused = await onA.delete(`/api/admin/sites/${siteC.id}`);
      expect(refused.statusCode).toBe(409);
      expect(errorOf(refused)).toMatchObject({ code: 'SITE_NOT_EMPTY', details: { homes: 1 } });

      expectStatus(await setHome(onA, { definition: topic.definition, version: moved.version }, null), 200);
      expectStatus(await onA.delete(`/api/admin/sites/${siteC.id}`), 204);
    });

    it('deletes a workspace that only a deleted type still names as its home', async () => {
      const siteD = expectStatus(
        await onA.post('/api/admin/sites', { key: 'd', name: 'Site D' }),
        201,
      ).json<Site>();
      const gone = await create(onA, collection('gone'), { scope: 'network' });
      const homed = expectStatus(await setHome(onA, gone, siteD.id), 200).json<HomeBody>();
      expectStatus(
        await onA.delete(
          `/api/admin/models/${gone.definition.id}?expectedVersion=${homed.version}&acknowledgeBreaking=true`,
        ),
        200,
      );
      expectStatus(await onA.delete(`/api/admin/sites/${siteD.id}`), 204);
      const row = await database.current.db
        .selectFrom('models')
        .select('home_site_id')
        .where('id', '=', gone.definition.id)
        .executeTakeFirstOrThrow();
      expect(row.home_site_id).toBeNull();
    });
  });
});
