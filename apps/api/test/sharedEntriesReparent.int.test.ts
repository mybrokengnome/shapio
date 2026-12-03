import { randomUUID } from 'node:crypto';
import type { LockFile } from '@shapio/schema';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SHARED_ENTRIES_FAN_OUT_JOB } from '../src/constants/sharedEntries.js';
import { PRIMARY_SITE_ID, SITE_HEADER } from '../src/constants/sites.js';
import { createJobHandlers, createSharedEntriesJobHandlers } from '../src/jobs/handlers/index.js';
import { createWorker, type Worker } from '../src/jobs/worker.js';
import type { ModelAction } from '../src/permissions/types.js';
import * as publicationsRepository from '../src/repositories/publications.js';
import * as sharedEntriesRepository from '../src/repositories/sharedEntries.js';
import { createAdmin, login } from './helpers/adminIdentity.js';
import {
  createRole,
  createTokenForRole,
  expectStatus,
  runContentSchemaJobs,
  type EntryBody,
  type ModelBody,
} from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { silentLogger } from './helpers/silentLogger.js';
import { useTestDatabase } from './helpers/testDatabase.js';
import { waitFor } from './helpers/waitFor.js';

type ErrorBody = { error: { code: string; details?: Record<string, unknown> } };
type DefinitionBody = ModelBody & { home: { siteId: string } | null };
type ExportBody = {
  schemaVersion: number;
  definitions: Array<{
    definition: { id: string; kind: string; apiKey: string };
    version: number;
    hash: string;
  }>;
};

const errorOf = (response: LightMyRequestResponse) => response.json<ErrorBody>().error;

/**
 * A model's entries live where its family's root has its home (plan shared-content, D1), so moving a model
 * into, out of, or between homed families through `extends` moves them too. Every path that can make that
 * change is held to the home rules: no entries elsewhere, no links from other workspaces, and the caller's
 * right to read and publish the type where the entries are published from (`HOME_FORBIDDEN`). An allowed
 * move forces a fan-out, so the readers take a new number.
 */
describe('shared entries: re-parenting across a home', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let network: SchemaClient;
  let siteB: string;
  let author: DefinitionBody;
  const workers: Worker[] = [];
  const db = () => database.current.db;

  const as = (client: SchemaClient, siteKey: string) => {
    const headers = { [SITE_HEADER]: siteKey };
    return {
      get: (url: string) => client.request({ method: 'GET', url, headers }),
      post: (url: string, payload: unknown) =>
        client.request({ method: 'POST', url, payload: payload as object, headers }),
      put: (url: string, payload: unknown) =>
        client.request({ method: 'PUT', url, payload: payload as object, headers }),
      delete: (url: string) => client.request({ method: 'DELETE', url, headers }),
    };
  };
  const onA = () => as(network, 'default');
  const onB = () => as(network, 'b');

  const createShared = async (definition: Record<string, unknown>) => {
    const created = expectStatus(
      await onA().post('/api/admin/models', { definition, scope: 'network' }),
      201,
    ).json<{
      definitionId: string;
    }>();
    return getModel(created.definitionId);
  };
  const getModel = async (id: string) =>
    expectStatus(await onA().get(`/api/admin/models/${id}`), 200).json<DefinitionBody>();
  const collection = (apiKey: string, extra: Record<string, unknown> = {}) => ({
    kind: 'collection',
    apiKey,
    label: apiKey,
    // Each type's own field, so a kind never collides with what it inherits.
    fields: [{ apiKey: `${apiKey}Note`, label: 'Note', type: 'string' }],
    ...extra,
  });
  /** `PUT /api/admin/models/:id` with the definition changed by `change`, then any job it started. */
  const update = async (model: DefinitionBody, change: (definition: Record<string, unknown>) => unknown) => {
    const response = await onA().put(`/api/admin/models/${model.definition.id}`, {
      definition: change({ ...model.definition }),
      expectedVersion: model.version,
      acknowledgeBreaking: true,
      acknowledgeDestructive: true,
    });
    if (response.statusCode === 202) {
      await runContentSchemaJobs(db());
    }
    return response;
  };
  const extendsOf = async (id: string) => (await getModel(id)).definition.extends;
  const createEntry = async (site: ReturnType<typeof onA>, modelKey: string, data: Record<string, unknown>) =>
    expectStatus(
      await site.post(`/api/admin/content/${modelKey}`, { data, publish: true }),
      201,
    ).json<EntryBody>();

  const runFanOut = async () => {
    const worker = createWorker({
      db: db(),
      handlers: createJobHandlers(createSharedEntriesJobHandlers({ db: db() })),
      workerId: `test-${randomUUID()}`,
      concurrency: 2,
      pollIntervalMs: 20,
      leaseMs: 10_000,
      log: silentLogger,
    });
    workers.push(worker);
    await waitFor(
      async () => {
        await worker.tick();
        await waitFor(async () => worker.runningJobIds.size === 0);
        const open = await db()
          .selectFrom('jobs')
          .select(['id'])
          .where('type', '=', SHARED_ENTRIES_FAN_OUT_JOB)
          .where('status', 'in', ['pending', 'running'])
          .execute();
        return open.length === 0;
      },
      { description: 'every fan-out job finished' },
    );
  };
  /** B took a new number since `before`, linked to the home's number. */
  const expectReaderNumbered = async (before: number) => {
    await runFanOut();
    expect(await publicationsRepository.currentSeq(siteB, db())).toBeGreaterThan(before);
    expect(await sharedEntriesRepository.findLatestHomeSeq(siteB, PRIMARY_SITE_ID, db())).toBe(
      await publicationsRepository.currentSeq(PRIMARY_SITE_ID, db()),
    );
  };

  beforeAll(async () => {
    testApp = await createTestApp(database.current, { schemaListen: false });
    network = schemaClient(testApp.app, await createRoleToken(db()));
    siteB = expectStatus(await onA().post('/api/admin/sites', { key: 'b', name: 'Site B' }), 201).json<{
      id: string;
    }>().id;
    author = await createShared(
      collection('author', {
        pluralApiKey: 'authors',
        fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
      }),
    );
    expectStatus(
      await onA().put(`/api/admin/models/${author.definition.id}/home`, {
        siteId: PRIMARY_SITE_ID,
        version: author.version,
      }),
      200,
    );
    await runFanOut();
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.stop(500)));
  });

  afterAll(async () => {
    await testApp.app.close();
  });

  describe('into a homed family', () => {
    it('refuses a model PUT that applies at once while another workspace holds entries of the type', async () => {
      const person = await createShared(collection('person', { pluralApiKey: 'people' }));
      await createEntry(onB(), 'person', { personNote: 'In B' });
      const refused = await update(person, (definition) => ({
        ...definition,
        extends: author.definition.id,
      }));
      expect(refused.statusCode).toBe(409);
      expect(errorOf(refused)).toMatchObject({
        code: 'HOME_IN_USE',
        details: { reason: 'entriesElsewhere', entries: 1 },
      });
      expect(await extendsOf(person.definition.id)).toBeUndefined();
    });

    it('refuses a model PUT that converts in a job while another workspace holds entries of the type', async () => {
      // Leaving `carton` drops its field, so the change converts entries in a job.
      const carton = await createShared(collection('carton', { pluralApiKey: 'cartons' }));
      const parcel = await createShared(
        collection('parcel', { pluralApiKey: 'parcels', extends: carton.definition.id }),
      );
      await createEntry(onB(), 'parcel', { parcelNote: 'In B' });
      const refused = await update(parcel, (definition) => ({
        ...definition,
        extends: author.definition.id,
      }));
      expect(refused.statusCode).toBe(409);
      expect(errorOf(refused)).toMatchObject({
        code: 'HOME_IN_USE',
        details: { reason: 'entriesElsewhere', entries: 1 },
      });
      // Requested for a job: no caller to show per-workspace detail to.
      expect(errorOf(refused).details).not.toHaveProperty('sites');
      expect(await extendsOf(parcel.definition.id)).toBe(carton.definition.id);
    });

    it('moves a type with entries only in the home at once, and the readers take a new number', async () => {
      const writer = await createShared(collection('writer', { pluralApiKey: 'writers' }));
      await createEntry(onA(), 'writer', { writerNote: 'In the home' });
      const before = await publicationsRepository.currentSeq(siteB, db());
      const moved = await update(writer, (definition) => ({ ...definition, extends: author.definition.id }));
      expect(moved.statusCode).toBe(200);
      expect((await getModel(writer.definition.id)).home?.siteId).toBe(PRIMARY_SITE_ID);
      await expectReaderNumbered(before);
    });

    it('refuses a type with entries only in the home when the move converts them in a job', async () => {
      const tray = await createShared(collection('tray', { pluralApiKey: 'trays' }));
      const pallet = await createShared(
        collection('pallet', { pluralApiKey: 'pallets', extends: tray.definition.id }),
      );
      await createEntry(onA(), 'pallet', { palletNote: 'In the home' });
      const refused = await update(pallet, (definition) => ({
        ...definition,
        extends: author.definition.id,
      }));
      expect(refused.statusCode).toBe(403);
      expect(errorOf(refused).code).toBe('HOME_FORBIDDEN');
      expect(refused.json<{ error: { message: string } }>().error.message).toBe(
        'This change converts existing entries in the background, so it cannot move a content type into or out of a family that has a home workspace. Clear the home workspace in the content type editor, make the change, then set the home again.',
      );
      expect(await extendsOf(pallet.definition.id)).toBe(tray.definition.id);
    });

    it('moves an empty type at once, and the readers take a new number', async () => {
      const editor = await createShared(collection('editor', { pluralApiKey: 'editors' }));
      const before = await publicationsRepository.currentSeq(siteB, db());
      const moved = await update(editor, (definition) => ({ ...definition, extends: author.definition.id }));
      expect(moved.statusCode).toBe(200);
      expect(await extendsOf(editor.definition.id)).toBe(author.definition.id);
      expect((await getModel(editor.definition.id)).home?.siteId).toBe(PRIMARY_SITE_ID);
      await expectReaderNumbered(before);
    });

    it('refuses it through schema apply and a change set too', async () => {
      const guest = await createShared(collection('visitor', { pluralApiKey: 'visitors' }));
      await createEntry(onB(), 'visitor', { visitorNote: 'In B' });

      const exported = expectStatus(await onA().get('/api/admin/schema/export'), 200).json<ExportBody>();
      const base = {
        formatVersion: 1,
        schemaVersion: exported.schemaVersion,
        definitions: Object.fromEntries(
          exported.definitions.map(({ definition, version, hash }) => [
            definition.id,
            { kind: definition.kind, apiKey: definition.apiKey, version, hash },
          ]),
        ),
      } as LockFile;
      const applied = await onA().post('/api/admin/schema/apply', {
        definitions: exported.definitions.map(({ definition }) =>
          definition.id === guest.definition.id
            ? { ...definition, extends: author.definition.id }
            : definition,
        ),
        base,
        acknowledgeBreaking: true,
        acknowledgeDestructive: true,
      });
      // A schema apply applies at once without the editor's rights check: refused before anything moves.
      expect(applied.statusCode).toBe(403);
      expect(errorOf(applied).code).toBe('HOME_FORBIDDEN');
      expect(await extendsOf(guest.definition.id)).toBeUndefined();

      const set = expectStatus(await onA().post('/api/admin/change-sets', { title: 'Re-parent' }), 201).json<{
        id: string;
        version: number;
      }>();
      expectStatus(
        await onA().put(`/api/admin/change-sets/${set.id}/schema/${guest.definition.id}`, {
          category: 'model',
          definition: { ...guest.definition, extends: author.definition.id },
          baseVersion: guest.version,
        }),
        200,
      );
      const current = expectStatus(await onA().get(`/api/admin/change-sets/${set.id}`), 200).json<{
        version: number;
      }>();
      const shipped = await onA().post(`/api/admin/change-sets/${set.id}/ship`, {
        expectedVersion: current.version,
        acknowledgeBreaking: true,
        acknowledgeDestructive: true,
      });
      // The ship is accepted and runs; the activation refuses it, so the set ends failed with the reason.
      expect(shipped.statusCode).toBe(200);
      expect(shipped.json<{ status: string; error: { code: string } | null }>()).toMatchObject({
        status: 'failed',
        error: { code: 'HOME_FORBIDDEN' },
      });
      await runContentSchemaJobs(db());
      expect(await extendsOf(guest.definition.id)).toBeUndefined();
      // B's entry is still B's, readable and deletable there.
      const listed = expectStatus(await onB().get('/api/admin/content/visitor'), 200).json<{
        items: unknown[];
      }>();
      expect(listed.items).toHaveLength(1);
    });
  });

  describe('out of a homed family', () => {
    it('refuses while other workspaces link to its entries', async () => {
      const guest = await createShared(
        collection('guest', {
          pluralApiKey: 'guests',
          extends: author.definition.id,
          fields: [{ apiKey: 'blog', label: 'Blog', type: 'string' }],
        }),
      );
      const ada = await createEntry(onA(), 'guest', { name: 'Ada', blog: 'ada.dev' });
      const post = await (async () => {
        const created = expectStatus(
          await onB().post('/api/admin/models', {
            definition: {
              kind: 'collection',
              apiKey: 'post',
              label: 'Post',
              fields: [
                { apiKey: 'title', label: 'Title', type: 'string' },
                {
                  apiKey: 'writer',
                  label: 'Writer',
                  type: 'relation',
                  // The kind itself: a relation to the whole family would refuse the move on its own
                  // (RELATION_VALUES_EXIST), whatever the homes.
                  settings: { target: guest.definition.id, cardinality: 'one' },
                },
              ],
            },
          }),
          201,
        ).json<{ definitionId: string }>();
        return created.definitionId;
      })();
      expect(post).toBeTruthy();
      const linking = await createEntry(onB(), 'post', { title: 'Hello', writer: ada.id });

      const current = await getModel(guest.definition.id);
      const withoutParent = (definition: Record<string, unknown>) => {
        const { extends: _parent, ...rest } = definition;
        return {
          ...rest,
          fields: [...guest.definition.fields, { apiKey: 'name', label: 'Name', type: 'string' }],
        };
      };
      // Leaving the family drops the inherited fields of its entries, so the change is requested for a job;
      // the link from B refuses it as on every path (totals only: no caller to show detail to).
      const refused = await update(current, withoutParent);
      expect(refused.statusCode).toBe(409);
      expect(errorOf(refused)).toMatchObject({
        code: 'HOME_IN_USE',
        details: { reason: 'linkedFromElsewhere', entries: 1 },
      });
      expect(errorOf(refused).details).not.toHaveProperty('sites');
      expect(await extendsOf(guest.definition.id)).toBe(author.definition.id);
      expectStatus(await onB().get(`/api/admin/content/post/${linking.id}`), 200);
    });

    it('refuses a kind with entries that would convert in a job, and leaves through clearing the home first', async () => {
      const team = await createShared(collection('team', { pluralApiKey: 'teams' }));
      expectStatus(
        await onA().put(`/api/admin/models/${team.definition.id}/home`, {
          siteId: PRIMARY_SITE_ID,
          version: team.version,
        }),
        200,
      );
      const squad = await createShared(
        collection('squad', { pluralApiKey: 'squads', extends: team.definition.id }),
      );
      await createEntry(onA(), 'squad', { squadNote: 'In the home' });
      const { extends: _parent, ...withoutParent } = squad.definition;
      const refused = await update(squad, () => withoutParent);
      expect(refused.statusCode).toBe(403);
      expect(errorOf(refused).code).toBe('HOME_FORBIDDEN');
      expect(await extendsOf(squad.definition.id)).toBe(team.definition.id);

      // Clear the home, make the change, set the home again; each home change numbers the readers.
      const homed = await getModel(team.definition.id);
      expectStatus(
        await onA().put(`/api/admin/models/${team.definition.id}/home`, {
          siteId: null,
          version: homed.version,
        }),
        200,
      );
      const left = await update(await getModel(squad.definition.id), () => withoutParent);
      expect(left.statusCode).toBe(202);
      expect(await extendsOf(squad.definition.id)).toBeUndefined();
      const before = await publicationsRepository.currentSeq(siteB, db());
      const cleared = await getModel(team.definition.id);
      expectStatus(
        await onA().put(`/api/admin/models/${team.definition.id}/home`, {
          siteId: PRIMARY_SITE_ID,
          version: cleared.version,
        }),
        200,
      );
      expect((await getModel(squad.definition.id)).home).toBeNull();
      await expectReaderNumbered(before);
    });

    it('moves an empty type out of and into a homed family through a change that runs as a job', async () => {
      const box = await createShared(collection('box', { pluralApiKey: 'boxes' }));
      const crate = await createShared(
        collection('crate', { pluralApiKey: 'crates', extends: box.definition.id }),
      );
      // Into: leaving `box` drops its field, so the change converts in a job; nothing to convert or publish.
      let before = await publicationsRepository.currentSeq(siteB, db());
      const into = await update(crate, (definition) => ({ ...definition, extends: author.definition.id }));
      expect(into.statusCode).toBe(202);
      expect(await extendsOf(crate.definition.id)).toBe(author.definition.id);
      expect((await getModel(crate.definition.id)).home?.siteId).toBe(PRIMARY_SITE_ID);
      await expectReaderNumbered(before);

      // Out again: the same, the other way.
      before = await publicationsRepository.currentSeq(siteB, db());
      const current = await getModel(crate.definition.id);
      const { extends: _parent, ...withoutParent } = current.definition;
      const out = await update(current, () => withoutParent);
      expect(out.statusCode).toBe(202);
      expect(await extendsOf(crate.definition.id)).toBeUndefined();
      expect((await getModel(crate.definition.id)).home).toBeNull();
      await runFanOut();
      expect(await publicationsRepository.currentSeq(siteB, db())).toBeGreaterThan(before);
    });
  });

  describe('the caller’s rights in the home', () => {
    const roleToken = async (actions: ModelAction[], modelId: string) => {
      const roleId = await createRole(db(), 'admin', [
        // A network schema right and the type's schema right, as the review's caller had.
        { action: 'schema.create' as ModelAction, modelId: null },
        { action: 'schemaManage', modelId },
        ...actions.map((action) => ({ action, modelId })),
      ]);
      return schemaClient(testApp.app, await createTokenForRole(db(), roleId));
    };

    it('refuses setting a home without read and publish there (HOME_FORBIDDEN), allows it with both', async () => {
      const notes = await createShared(collection('note', { pluralApiKey: 'notes' }));
      for (const actions of [[], ['read'], ['publish']] as ModelAction[][]) {
        const caller = as(await roleToken(actions, notes.definition.id), 'default');
        const refused = await caller.put(`/api/admin/models/${notes.definition.id}/home`, {
          siteId: siteB,
          version: notes.version,
        });
        expect(refused.statusCode).toBe(403);
        expect(errorOf(refused).code).toBe('HOME_FORBIDDEN');
      }
      expect((await getModel(notes.definition.id)).home).toBeNull();

      const allowed = as(await roleToken(['read', 'publish'], notes.definition.id), 'default');
      expectStatus(
        await allowed.put(`/api/admin/models/${notes.definition.id}/home`, {
          siteId: siteB,
          version: notes.version,
        }),
        200,
      );
      const homed = await getModel(notes.definition.id);
      expect(homed.home?.siteId).toBe(siteB);

      // Clearing needs the same rights in the current home.
      const refusedClear = await as(await roleToken([], notes.definition.id), 'default').put(
        `/api/admin/models/${notes.definition.id}/home`,
        { siteId: null, version: homed.version },
      );
      expect(refusedClear.statusCode).toBe(403);
      expect(errorOf(refusedClear).code).toBe('HOME_FORBIDDEN');
      expectStatus(
        await allowed.put(`/api/admin/models/${notes.definition.id}/home`, {
          siteId: null,
          version: homed.version,
        }),
        200,
      );
    });

    it('refuses a re-parent into a homed family without read and publish in the home', async () => {
      const memo = await createShared(collection('memo', { pluralApiKey: 'memos' }));
      // Rights on the moving type and on the root, but not read and publish of the type in the home.
      const caller = as(await roleToken([], memo.definition.id), 'default');
      const refused = await caller.put(`/api/admin/models/${memo.definition.id}`, {
        definition: { ...memo.definition, extends: author.definition.id },
        expectedVersion: memo.version,
        acknowledgeBreaking: true,
        acknowledgeDestructive: true,
      });
      expect(refused.statusCode).toBe(403);
      expect(await extendsOf(memo.definition.id)).toBeUndefined();
    });

    /**
     * An admin with the network schema rights on the type, and read and publish of it only in the listed
     * workspaces (a role assigned on each of them).
     */
    const adminWithContentIn = async (modelIds: readonly string[], siteIds: readonly string[]) => {
      const schemaRole = await createRole(db(), 'admin', [
        { action: 'schema.create' as ModelAction, modelId: null },
        ...modelIds.map((modelId) => ({ action: 'schemaManage' as const, modelId })),
      ]);
      const contentRole = await createRole(
        db(),
        'admin',
        modelIds.flatMap((modelId) => [
          { action: 'read' as const, modelId },
          { action: 'publish' as const, modelId },
        ]),
      );
      const owner = await login(testApp.app, await createAdmin(db()));
      const admin = await createAdmin(db(), { roleKeys: [] });
      expectStatus(
        await testApp.app.inject({
          method: 'PATCH',
          url: `/api/admin/users/${admin.id}`,
          headers: { ...owner.headers, [SITE_HEADER]: 'default' },
          payload: {
            assignments: [
              { roleId: schemaRole, siteId: null },
              ...siteIds.map((siteId) => ({ roleId: contentRole, siteId })),
            ],
          },
        }),
        200,
      );
      const session = await login(testApp.app, admin);
      const headers = { ...session.headers, [SITE_HEADER]: 'default' };
      return {
        put: (url: string, payload: unknown) =>
          testApp.app.inject({ method: 'PUT', url, payload: payload as object, headers }),
      };
    };

    it('refuses moving a home unless the caller may read and publish in both the old and the new home', async () => {
      const ledger = await createShared(collection('ledger', { pluralApiKey: 'ledgers' }));
      expectStatus(
        await onA().put(`/api/admin/models/${ledger.definition.id}/home`, {
          siteId: PRIMARY_SITE_ID,
          version: ledger.version,
        }),
        200,
      );
      const homed = await getModel(ledger.definition.id);
      for (const only of [[PRIMARY_SITE_ID], [siteB]]) {
        const caller = await adminWithContentIn([ledger.definition.id], only);
        const refused = await caller.put(`/api/admin/models/${ledger.definition.id}/home`, {
          siteId: siteB,
          version: homed.version,
        });
        expect(refused.statusCode).toBe(403);
        expect(errorOf(refused).code).toBe('HOME_FORBIDDEN');
      }
      expect((await getModel(ledger.definition.id)).home?.siteId).toBe(PRIMARY_SITE_ID);
      const both = await adminWithContentIn([ledger.definition.id], [PRIMARY_SITE_ID, siteB]);
      expectStatus(
        await both.put(`/api/admin/models/${ledger.definition.id}/home`, {
          siteId: siteB,
          version: homed.version,
        }),
        200,
      );
      expect((await getModel(ledger.definition.id)).home?.siteId).toBe(siteB);
    });

    it('refuses a re-parent between homes for a caller with rights in only one of them', async () => {
      // Roots without fields of their own, so the kind's move converts nothing and applies at once.
      const rootA = await createShared(collection('shelf', { pluralApiKey: 'shelves', fields: [] }));
      const rootB = await createShared(collection('rack', { pluralApiKey: 'racks', fields: [] }));
      for (const [root, siteId] of [
        [rootA, PRIMARY_SITE_ID],
        [rootB, siteB],
      ] as const) {
        expectStatus(
          await onA().put(`/api/admin/models/${root.definition.id}/home`, { siteId, version: root.version }),
          200,
        );
      }
      const bin = await createShared(
        collection('bin', { pluralApiKey: 'bins', extends: rootA.definition.id }),
      );
      const ids = [bin.definition.id, rootA.definition.id, rootB.definition.id];
      for (const only of [[PRIMARY_SITE_ID], [siteB]]) {
        const caller = await adminWithContentIn(ids, only);
        const current = await getModel(bin.definition.id);
        const refused = await caller.put(`/api/admin/models/${bin.definition.id}`, {
          definition: { ...current.definition, extends: rootB.definition.id },
          expectedVersion: current.version,
          acknowledgeBreaking: true,
          acknowledgeDestructive: true,
        });
        expect(refused.statusCode).toBe(403);
        expect(errorOf(refused).code).toBe('HOME_FORBIDDEN');
      }
      expect(await extendsOf(bin.definition.id)).toBe(rootA.definition.id);
      const both = await adminWithContentIn(ids, [PRIMARY_SITE_ID, siteB]);
      const current = await getModel(bin.definition.id);
      expectStatus(
        await both.put(`/api/admin/models/${bin.definition.id}`, {
          definition: { ...current.definition, extends: rootB.definition.id },
          expectedVersion: current.version,
          acknowledgeBreaking: true,
          acknowledgeDestructive: true,
        }),
        200,
      );
      expect((await getModel(bin.definition.id)).home?.siteId).toBe(siteB);
    });
  });
});
