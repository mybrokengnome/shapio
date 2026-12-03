import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '../src/db/index.js';
import * as postgresMigration from '../src/db/migrations/20261206120000_shared_links_per_home.js';
import * as mysqlMigration from '../src/db/migrations/mysql/20261206120000_shared_links_per_home.js';
import * as sqliteMigration from '../src/db/migrations/sqlite/20261206120000_shared_links_per_home.js';
import { sqliteDriverOf } from '../src/db/sqlite/index.js';
import * as sharedEntriesRepository from '../src/repositories/sharedEntries.js';
import { testDialect } from './helpers/dialect.js';
import { useTestDatabase } from './helpers/testDatabase.js';

const MIGRATIONS = { postgres: postgresMigration, mysql: mysqlMigration, sqlite: sqliteMigration } as const;

/**
 * A reading workspace's number may link several homes (plan shared-content, D3), on every dialect: `up` (in
 * the template) allows it, `down` keeps the link of the lowest home ID per number and restores one link per
 * number, `up` again allows several.
 */
describe('migration: shared links per home', () => {
  const database = useTestDatabase();
  const migration = MIGRATIONS[testDialect()];
  const run = (step: (db: Kysely<unknown>) => Promise<void>) => {
    const { db } = database.current;
    const sqlite = sqliteDriverOf(db);
    const untyped = db as unknown as Kysely<unknown>;
    return sqlite ? sqlite.withForeignKeysOff(() => step(untyped)) : step(untyped);
  };

  const createSite = async (db: Database, key: string) => {
    const site = await db
      .insertInto('sites')
      .values({ key, name: key })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto('publication_state').values({ site_id: site.id }).execute();
    return site.id;
  };

  it('links several homes per number after up, one after down', async () => {
    const { db } = database.current;
    const reader = await createSite(db, 'reader');
    const [first, second] = [await createSite(db, 'homea'), await createSite(db, 'homeb')].sort();
    await db
      .insertInto('publication_snapshots')
      .values({ site_id: reader, seq: '1', source: 'shared' })
      .execute();
    const link = (homeSiteId: string, homeSeq: number) =>
      sharedEntriesRepository.insertLink({ siteId: reader, seq: 1, homeSiteId, homeSeq }, db);
    await link(second ?? '', 7);
    await link(first ?? '', 4);
    await expect(link(first ?? '', 5)).rejects.toThrow();
    expect(await sharedEntriesRepository.findHomeSeqsAt(reader, 1, [first ?? '', second ?? ''], db)).toEqual(
      new Map([
        [first, 4],
        [second, 7],
      ]),
    );

    await run(migration.down);
    expect(await sharedEntriesRepository.findLinksOfSnapshots(reader, [1], db)).toEqual([
      { siteId: reader, seq: 1, homeSiteId: first, homeSeq: 4 },
    ]);
    await expect(link(second ?? '', 7)).rejects.toThrow();

    await run(migration.up);
    await link(second ?? '', 7);
    expect(await sharedEntriesRepository.findLinksOfSnapshots(reader, [1], db)).toHaveLength(2);
  });
});
