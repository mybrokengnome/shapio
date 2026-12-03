import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS } from '../src/db/migrations/index.js';
import { createMigrator } from '../src/db/migrator.js';
import {
  createSharedDefinition,
  expectStatus,
  runContentSchemaJobs,
  type EntryBody,
} from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { isMysqlRun, isSqliteRun } from './helpers/dialect.js';
import { createRoleToken, schemaClient } from './helpers/schemaAdmin.js';
import { useTestDatabase } from './helpers/testDatabase.js';

const MIGRATION = '20261208150000_mysql_cross_workspace_links';
const BEFORE = Object.keys(MIGRATIONS)
  .sort()
  .filter((name) => name < MIGRATION)
  .at(-1) as string;

/**
 * Migration 20261208150000_mysql_cross_workspace_links on every dialect: on MySQL `up` drops the foreign key from
 * relation edges to entries and `down` restores it, first removing edges whose entry no longer exists (only
 * possible without the key); PostgreSQL and SQLite keep the key throughout.
 */
describe('the relation edge key migration', () => {
  const database = useTestDatabase();
  let testApp: TestApp;

  const hasKey = async () => {
    const { db } = database.current;
    if (isSqliteRun()) {
      const rows = await sql<{
        table: string;
      }>`select "table" from pragma_foreign_key_list('relation_edges')`.execute(db);
      return rows.rows.some((row) => row.table === 'entries');
    }
    const rows = isMysqlRun()
      ? await sql<{ n: number | string }>`select count(*) as n from information_schema.referential_constraints
          where constraint_schema = database() and constraint_name = 'relation_edges_target_entry_id_fkey'`.execute(
          db,
        )
      : await sql<{ n: number | string }>`select count(*) as n from pg_constraint
          where conname = 'relation_edges_target_entry_id_fkey'`.execute(db);
    return Number(rows.rows[0]?.n ?? 0) > 0;
  };
  const targets = async (sourceId: string) =>
    (
      await database.current.db
        .selectFrom('relation_edges')
        .select('target_entry_id')
        .where('source_entry_id', '=', sourceId)
        .execute()
    )
      .map((row) => row.target_entry_id)
      .sort();

  beforeAll(async () => {
    testApp = await createTestApp(database.current, { schemaListen: false });
  });

  afterAll(async () => {
    await testApp.app.close();
  });

  it('drops the key on MySQL only, and down removes orphan edges, then restores it', async () => {
    const { db } = database.current;
    expect(await hasKey()).toBe(!isMysqlRun());
    const admin = schemaClient(testApp.app, await createRoleToken(db));
    await createSharedDefinition(admin, {
      kind: 'collection',
      apiKey: 'card',
      label: 'Card',
      fields: [
        { apiKey: 'next', label: 'Next', type: 'relation', settings: { target: '*', cardinality: 'one' } },
      ],
    });
    await runContentSchemaJobs(db);
    const target = expectStatus(
      await admin.post('/api/admin/content/card', { data: {} }),
      201,
    ).json<EntryBody>();
    const source = expectStatus(
      await admin.post('/api/admin/content/card', { data: { next: target.id } }),
      201,
    ).json<EntryBody>();
    const orphan = randomUUID();
    if (isMysqlRun()) {
      // Without the key, an edge can point at an entry that is gone.
      const [edge] = await db
        .selectFrom('relation_edges')
        .selectAll()
        .where('source_entry_id', '=', source.id)
        .execute();
      await db
        .insertInto('relation_edges')
        .values({ ...edge!, position: 99, target_entry_id: orphan })
        .execute();
      expect(await targets(source.id)).toEqual([orphan, target.id].sort());
    }

    const migrator = createMigrator(db);
    expect((await migrator.migrateTo(BEFORE)).error).toBeUndefined();
    expect(await hasKey()).toBe(true);
    expect(await targets(source.id)).toEqual([target.id]);

    expect((await migrator.migrateToLatest()).error).toBeUndefined();
    expect(await hasKey()).toBe(!isMysqlRun());
    expect(await targets(source.id)).toEqual([target.id]);
  });
});
