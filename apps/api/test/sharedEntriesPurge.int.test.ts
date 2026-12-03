import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SITE_HEADER } from '../src/constants/sites.js';
import * as contentPurgeRepository from '../src/repositories/contentPurge.js';
import {
  createSharedDefinition,
  expectStatus,
  runContentSchemaJobs,
  type EntryBody,
  type ModelBody,
} from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { useTestDatabase } from './helpers/testDatabase.js';

/**
 * Entry rows are hard-deleted in two places only, both in a workspace's delete (services/sites.ts): its own
 * soft-deleted entries (`purgeDeletedEntriesOfSite`) and those of its deleted definitions wherever they are
 * (`purgeDeletedEntriesOfModels`). Each removes the relation edges that point at those entries first, so no edge
 * is left pointing at a purged entry. PostgreSQL and SQLite also refuse such a delete through the edges' foreign
 * key (no action); MySQL has no such key (migration 20261208150000_mysql_cross_workspace_links), so this is
 * what keeps it equal. The edges here come from another workspace: a draft link to a shared entry kept after
 * its type's home was cleared, the only way an edge can point at a soft-deleted entry of another workspace.
 */
describe('purging entries that another workspace links to', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let network: SchemaClient;

  const on = (site: string) => ({
    post: (url: string, payload: unknown) =>
      network.request({ method: 'POST', url, payload: payload as object, headers: { [SITE_HEADER]: site } }),
    delete: (url: string) => network.request({ method: 'DELETE', url, headers: { [SITE_HEADER]: site } }),
  });
  const setHome = async (model: ModelBody, siteId: string | null) => {
    const current = expectStatus(
      await network.get(`/api/admin/models/${model.definition.id}`),
      200,
    ).json<ModelBody>();
    expectStatus(
      await network.put(`/api/admin/models/${model.definition.id}/home`, {
        siteId,
        version: current.version,
      }),
      200,
    );
  };
  const edgesTo = async (entryId: string) =>
    database.current.db
      .selectFrom('relation_edges')
      .select('source_entry_id')
      .where('target_entry_id', '=', entryId)
      .execute();
  const entryRow = async (entryId: string) =>
    database.current.db.selectFrom('entries').select('id').where('id', '=', entryId).executeTakeFirst();

  /**
   * A shared `<name>` homed in workspace `homeKey`, one published entry of it there linked from a draft in
   * `reader`, then the home cleared and the entry deleted in its workspace: a draft edge at a soft-deleted entry.
   */
  const linkedDeletedEntry = async (name: string, homeKey: string, homeId: string) => {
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
        {
          apiKey: 'target',
          label: 'Target',
          type: 'relation',
          settings: { target: homed.definition.id, cardinality: 'one' },
        },
      ],
    });
    await runContentSchemaJobs(database.current.db);
    await setHome(homed, homeId);
    const entry = expectStatus(
      await on(homeKey).post(`/api/admin/content/${name}`, { data: { name: 'Linked' }, publish: true }),
      201,
    ).json<EntryBody>();
    expectStatus(
      await on('reader').post(`/api/admin/content/${name}Note`, { data: { target: entry.id } }),
      201,
    );
    // A draft link neither holds back clearing the home nor the entry's delete (plan shared-content, D6).
    await setHome(homed, null);
    expectStatus(await on(homeKey).delete(`/api/admin/content/${name}/${entry.id}`), 204);
    expect(await edgesTo(entry.id)).toHaveLength(1);
    return { homed, entry };
  };

  let gone: { id: string; key: string };
  const primaryId = () =>
    database.current.db
      .selectFrom('sites')
      .select('id')
      .where('is_primary', '=', true)
      .executeTakeFirstOrThrow();

  beforeAll(async () => {
    testApp = await createTestApp(database.current, { schemaListen: false });
    network = schemaClient(testApp.app, await createRoleToken(database.current.db));
    for (const key of ['reader', 'gone']) {
      const site = expectStatus(await network.post('/api/admin/sites', { key, name: key }), 201).json<{
        id: string;
      }>();
      if (key === 'gone') {
        gone = { id: site.id, key };
      }
    }
  });

  afterAll(async () => {
    await testApp.app.close();
  });

  it('a workspace delete removes the edges at its purged entries before the entries', async () => {
    const { entry } = await linkedDeletedEntry('gadget', gone.key, gone.id);
    expectStatus(await network.delete(`/api/admin/sites/${gone.id}`), 204);
    expect(await entryRow(entry.id)).toBeUndefined();
    expect(await edgesTo(entry.id)).toEqual([]);
  });

  it('purging the entries of deleted definitions removes the edges at them too', async () => {
    const { homed, entry } = await linkedDeletedEntry('widget', 'default', (await primaryId()).id);
    await database.current.db
      .transaction()
      .execute((trx) => contentPurgeRepository.purgeDeletedEntriesOfModels([homed.definition.id], trx));
    expect(await entryRow(entry.id)).toBeUndefined();
    expect(await edgesTo(entry.id)).toEqual([]);
  });
});
