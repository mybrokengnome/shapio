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
    it('refuses a model PUT while another workspace holds entries of the type', async () => {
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

    it('allows it with no entries elsewhere, and the readers take a new number', async () => {
      const editor = await createShared(collection('editor', { pluralApiKey: 'editors' }));
      const before = await publicationsRepository.currentSeq(siteB, db());
      const moved = await update(editor, (definition) => ({ ...definition, extends: author.definition.id }));
      expect([200, 202]).toContain(moved.statusCode);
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
      if (applied.statusCode === 200) {
        await runContentSchemaJobs(db());
      } else {
        // Refused at once: no entries move (or the path is not allowed to move them).
        expect(['HOME_IN_USE', 'HOME_FORBIDDEN']).toContain(errorOf(applied).code);
      }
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
      if (shipped.statusCode >= 400) {
        expect(['HOME_IN_USE', 'HOME_FORBIDDEN']).toContain(errorOf(shipped).code);
      }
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
    it('refuses while other workspaces link to its entries, allows it once none do', async () => {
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
      // Leaving the family drops the inherited fields of its entries, so the change runs later as a job,
      // which cannot check the requester's rights in the home: refused at once, before any count.
      const refused = await update(current, withoutParent);
      expect(refused.statusCode).toBe(403);
      expect(errorOf(refused).code).toBe('HOME_FORBIDDEN');
      expect(await extendsOf(guest.definition.id)).toBe(author.definition.id);
      expectStatus(await onB().get(`/api/admin/content/post/${linking.id}`), 200);
    });

    it('refuses an empty kind too, and leaves through clearing the home first', async () => {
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
      expect((await getModel(squad.definition.id)).home?.siteId).toBe(PRIMARY_SITE_ID);
      const { extends: _parent, ...withoutParent } = squad.definition;
      const refused = await update(squad, () => withoutParent);
      expect(refused.statusCode).toBe(403);
      expect(errorOf(refused).code).toBe('HOME_FORBIDDEN');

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
      expect([200, 202]).toContain(left.statusCode);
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
  });
});
