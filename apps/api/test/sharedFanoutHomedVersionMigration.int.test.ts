import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import * as postgresMigration from '../src/db/migrations/20261207120000_shared_fanout_homed_version.js';
import * as mysqlMigration from '../src/db/migrations/mysql/20261207120000_shared_fanout_homed_version.js';
import * as sqliteMigration from '../src/db/migrations/sqlite/20261207120000_shared_fanout_homed_version.js';
import { sqliteDriverOf } from '../src/db/sqlite/index.js';
import * as sharedEntriesRepository from '../src/repositories/sharedEntries.js';
import { testDialect } from './helpers/dialect.js';
import { useTestDatabase } from './helpers/testDatabase.js';

const MIGRATIONS = { postgres: postgresMigration, mysql: mysqlMigration, sqlite: sqliteMigration } as const;

/**
 * `shared_fanout_state.homed_version` (plan shared-content, D3), on every dialect: `up` (in the template) adds
 * it and `ensureFanOutState` records the current schema version in it; `down` drops it, keeping the state;
 * `up` again adds it empty (null: no link is judged stale).
 */
describe('migration: shared fan-out homed version', () => {
  const database = useTestDatabase();
  const migration = MIGRATIONS[testDialect()];
  const run = (step: (db: Kysely<unknown>) => Promise<void>) => {
    const { db } = database.current;
    const sqlite = sqliteDriverOf(db);
    const untyped = db as unknown as Kysely<unknown>;
    return sqlite ? sqlite.withForeignKeysOff(() => step(untyped)) : step(untyped);
  };

  it('records the homing schema version after up, drops it on down, and adds it empty again', async () => {
    const { db } = database.current;
    const site = await db
      .insertInto('sites')
      .values({ key: 'home', name: 'home' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto('publication_state').values({ site_id: site.id }).execute();
    const { schema_version: version } = await db
      .selectFrom('system_versions')
      .select('schema_version')
      .executeTakeFirstOrThrow();
    await sharedEntriesRepository.ensureFanOutState(site.id, db);
    expect(await sharedEntriesRepository.listFanOutHomes(db)).toEqual([
      { homeSiteId: site.id, homedVersion: Number(version) },
    ]);

    await run(migration.down);
    const kept = await db.selectFrom('shared_fanout_state').select('home_site_id').execute();
    expect(kept.map((row) => row.home_site_id)).toEqual([site.id]);

    await run(migration.up);
    expect(await sharedEntriesRepository.listFanOutHomes(db)).toEqual([
      { homeSiteId: site.id, homedVersion: null },
    ]);
  });
});
