import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '../src/db/index.js';
import * as postgresMigration from '../src/db/migrations/20261204120000_shared_entries.js';
import * as mysqlMigration from '../src/db/migrations/mysql/20261204120000_shared_entries.js';
import * as sqliteMigration from '../src/db/migrations/sqlite/20261204120000_shared_entries.js';
import { sqliteDriverOf } from '../src/db/sqlite/index.js';
import * as schemaActivationsRepository from '../src/repositories/schemaActivations.js';
import * as schemaModelsRepository from '../src/repositories/schemaModels.js';
import * as sharedEntriesRepository from '../src/repositories/sharedEntries.js';
import { testDialect } from './helpers/dialect.js';
import { useTestDatabase } from './helpers/testDatabase.js';

const MIGRATIONS = { postgres: postgresMigration, mysql: mysqlMigration, sqlite: sqliteMigration } as const;

/**
 * Shared entries' storage (plan shared-content, WP1), on every dialect: the home column and its history, the
 * links between snapshot numbers, the fan-out state, their keys and cascades, and `down` then `up`.
 */
describe('migration: shared entries', () => {
  const database = useTestDatabase();
  const migration = MIGRATIONS[testDialect()];
  /** As the migrator runs a step: SQLite rebuilds `models` with foreign keys off (sqlite/driver.ts). */
  const run = (step: (db: Kysely<unknown>) => Promise<void>) => {
    const { db } = database.current;
    const sqlite = sqliteDriverOf(db);
    const untyped = db as unknown as Kysely<unknown>;
    return sqlite ? sqlite.withForeignKeysOff(() => step(untyped)) : step(untyped);
  };
  const up = () => run(migration.up);
  const down = () => run(migration.down);

  const primarySite = async (db: Database) =>
    (await db.selectFrom('sites').select('id').where('is_primary', '=', true).executeTakeFirstOrThrow()).id;

  const createSite = async (db: Database, key: string) => {
    const site = await db
      .insertInto('sites')
      .values({ key, name: key })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto('publication_state').values({ site_id: site.id }).execute();
    return site.id;
  };

  const createModel = async (db: Database) => {
    const id = randomUUID();
    await db
      .insertInto('models')
      .values({ id, api_key: `m${id.slice(0, 8)}`, kind: 'collection', site_id: null })
      .execute();
    return id;
  };

  /** A ledger row for a number, as `publications.nextSeq` writes it (links refer to it). */
  const takeNumber = async (db: Database, siteId: string, seq: number) => {
    await db
      .updateTable('publication_state')
      .set({ last_seq: String(seq) })
      .where('site_id', '=', siteId)
      .execute();
    await db
      .insertInto('publication_snapshots')
      .values({ site_id: siteId, seq: String(seq), source: 'shared' })
      .execute();
  };

  it('stores a home and records it with each activation', async () => {
    const { db } = database.current;
    const home = await primarySite(db);
    const modelId = await createModel(db);
    expect(await schemaModelsRepository.countHomedDefinitions(home, db)).toBe(0);
    await schemaModelsRepository.setHome({ id: modelId, homeSiteId: home, now: new Date() }, db);
    expect(await schemaModelsRepository.countHomedDefinitions(home, db)).toBe(1);
    // Without a home given, activation history takes the model's stored one.
    await schemaActivationsRepository.insert(
      { modelId, schemaVersion: 1000, siteId: null, revisionId: null },
      db,
    );
    await schemaModelsRepository.setHome({ id: modelId, homeSiteId: null, now: new Date() }, db);
    await schemaActivationsRepository.insert(
      { modelId, schemaVersion: 1001, siteId: null, revisionId: null },
      db,
    );
    // The backfill writes null unless told otherwise.
    await schemaActivationsRepository.insertMissing(
      [{ modelId, schemaVersion: 999, siteId: null, revisionId: null, backfilled: true }],
      db,
    );
    const rows = await db
      .selectFrom('schema_activations')
      .select(['schema_version', 'home_site_id'])
      .where('model_id', '=', modelId)
      .orderBy('schema_version')
      .execute();
    expect(rows).toEqual([
      { schema_version: 999, home_site_id: null },
      { schema_version: 1000, home_site_id: home },
      { schema_version: 1001, home_site_id: null },
    ]);
    const atVersion = await schemaActivationsRepository.findAt(1000, db);
    expect(atVersion.find((row) => row.modelId === modelId)?.homeSiteId).toBe(home);
    // A workspace cannot be deleted while it is a home.
    const other = await createSite(db, 'homed');
    await schemaModelsRepository.setHome({ id: modelId, homeSiteId: other, now: new Date() }, db);
    await expect(db.deleteFrom('sites').where('id', '=', other).execute()).rejects.toThrow();
  });

  it('links reader numbers to home numbers and reads them at a snapshot', async () => {
    const { db } = database.current;
    const home = await primarySite(db);
    const reader = await createSite(db, 'reader');
    const otherHome = await createSite(db, 'otherhome');
    expect(await sharedEntriesRepository.findLatestHomeSeq(reader, home, db)).toBeNull();
    // A link needs the reader's ledger row.
    await expect(
      sharedEntriesRepository.insertLink({ siteId: reader, seq: 1, homeSiteId: home, homeSeq: 4 }, db),
    ).rejects.toThrow();
    for (const [seq, homeSiteId, homeSeq] of [
      [1, home, 4],
      [2, otherHome, 7],
      [3, home, 9],
    ] as const) {
      await takeNumber(db, reader, seq);
      await sharedEntriesRepository.insertLink({ siteId: reader, seq, homeSiteId, homeSeq }, db);
    }
    // One link per home and number (several homes per number since 20261206120000_shared_links_per_home).
    await expect(
      sharedEntriesRepository.insertLink({ siteId: reader, seq: 3, homeSiteId: home, homeSeq: 8 }, db),
    ).rejects.toThrow();
    expect(await sharedEntriesRepository.findLatestHomeSeq(reader, home, db)).toBe(9);
    const at = (seq: number) => sharedEntriesRepository.findHomeSeqsAt(reader, seq, [home, otherHome], db);
    expect(await at(0)).toEqual(new Map());
    expect(await at(1)).toEqual(new Map([[home, 4]]));
    expect(await at(2)).toEqual(
      new Map([
        [home, 4],
        [otherHome, 7],
      ]),
    );
    expect(await at(50)).toEqual(
      new Map([
        [home, 9],
        [otherHome, 7],
      ]),
    );
    expect(await sharedEntriesRepository.findHomeSeqsAt(reader, 50, [], db)).toEqual(new Map());
    expect(
      (await sharedEntriesRepository.findLinksOfSnapshots(reader, [2, 3, 3], db)).sort(
        (a, b) => a.seq - b.seq,
      ),
    ).toEqual([
      { siteId: reader, seq: 2, homeSiteId: otherHome, homeSeq: 7 },
      { siteId: reader, seq: 3, homeSiteId: home, homeSeq: 9 },
    ]);
    // A reader's links go with it; a deleted home leaves them (history outlives it).
    await db.deleteFrom('shared_fanout_state').execute();
    await db.deleteFrom('publication_snapshots').where('site_id', '=', otherHome).execute();
    await db.deleteFrom('publication_state').where('site_id', '=', otherHome).execute();
    await db.deleteFrom('sites').where('id', '=', otherHome).execute();
    expect(await at(50)).toEqual(
      new Map([
        [home, 9],
        [otherHome, 7],
      ]),
    );
    await db.deleteFrom('sites').where('id', '=', reader).execute();
    expect(await sharedEntriesRepository.findLinksOfSnapshots(reader, [1, 2, 3], db)).toEqual([]);
  });

  it('tracks the fan-out per home', async () => {
    const { db } = database.current;
    const home = await createSite(db, 'fanhome');
    await db.updateTable('publication_state').set({ last_seq: '5' }).where('site_id', '=', home).execute();
    const plain = await createSite(db, 'plain');
    // Not a home: a number there changes nothing.
    expect(
      await db.transaction().execute((trx) => sharedEntriesRepository.requestFanOut(trx, plain, 1)),
    ).toBe(false);

    await sharedEntriesRepository.ensureFanOutState(home, db);
    await sharedEntriesRepository.ensureFanOutState(home, db);
    expect(await sharedEntriesRepository.findFanOutState(home, db)).toEqual({
      homeSiteId: home,
      requestedSeq: 5,
      linkedSeq: 5,
      force: false,
    });
    expect(await db.transaction().execute((trx) => sharedEntriesRepository.requestFanOut(trx, home, 6))).toBe(
      true,
    );
    await sharedEntriesRepository.forceFanOut(home, new Date(), db);
    const locked = await db
      .transaction()
      .execute((trx) => sharedEntriesRepository.lockFanOutState(home, trx));
    expect(locked).toEqual({ homeSiteId: home, requestedSeq: 6, linkedSeq: 5, force: true });
    await sharedEntriesRepository.markLinked(home, 6, new Date(), db);
    expect(await sharedEntriesRepository.findFanOutState(home, db)).toMatchObject({
      linkedSeq: 6,
      force: false,
    });
    await sharedEntriesRepository.deleteFanOutState(home, db);
    expect(await sharedEntriesRepository.findFanOutState(home, db)).toBeUndefined();
    // Deleted with its workspace.
    await sharedEntriesRepository.ensureFanOutState(home, db);
    await db.deleteFrom('publication_state').where('site_id', '=', home).execute();
    await db.deleteFrom('sites').where('id', '=', home).execute();
    expect(await sharedEntriesRepository.findFanOutState(home, db)).toBeUndefined();
  });

  it('down removes the feature and keeps entries, and up restores the schema', async () => {
    const { db } = database.current;
    const home = await primarySite(db);
    const modelId = await createModel(db);
    await schemaModelsRepository.setHome({ id: modelId, homeSiteId: home, now: new Date() }, db);
    const entry = await db
      .insertInto('entries')
      .values({ site_id: home, model_id: modelId })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('jobs')
      .values({ type: 'sharedEntries.fanOut', payload: JSON.stringify({ homeSiteId: home }) })
      .execute();
    await db
      .insertInto('webhooks')
      .values({
        name: 'Shared',
        url: 'https://example.com/hook',
        events: ['shared_entries.changed', 'entry.published'],
        secret_encrypted: 'x',
      })
      .execute();

    await down();

    expect(
      await db.selectFrom('jobs').select('id').where('type', '=', 'sharedEntries.fanOut').execute(),
    ).toEqual([]);
    const hooks = await db.selectFrom('webhooks').select('events').where('name', '=', 'Shared').execute();
    expect(hooks.map((hook) => hook.events)).toEqual([['entry.published']]);
    expect(await db.selectFrom('entries').select('id').where('id', '=', entry.id).execute()).toEqual([
      { id: entry.id },
    ]);

    await up();
    expect(
      await db
        .selectFrom('models')
        .select('home_site_id')
        .where('id', '=', modelId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ home_site_id: null });
    expect(await db.selectFrom('shared_content_links').select('seq').execute()).toEqual([]);

    // A second round trip with nothing to clean up.
    await down();
    await up();
  });
});
