import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import * as postgresMigration from '../src/db/migrations/20261205120000_promotion_staging.js';
import * as mysqlMigration from '../src/db/migrations/mysql/20261205120000_promotion_staging.js';
import * as sqliteMigration from '../src/db/migrations/sqlite/20261205120000_promotion_staging.js';
import * as changeSetItemsRepository from '../src/repositories/changeSetItems.js';
import * as changeSetsRepository from '../src/repositories/changeSets.js';
import { testDialect } from './helpers/dialect.js';
import { useTestDatabase } from './helpers/testDatabase.js';

const MIGRATIONS = { postgres: postgresMigration, mysql: mysqlMigration, sqlite: sqliteMigration } as const;

/**
 * Pulled sets hold what they create until they ship (plan promotion), on every dialect: an entry item may wait
 * for its entry when it is a pulled one, a set keeps its staged media, and `down` removes the waiting items,
 * restores the earlier shape check and the column, and `up` again round-trips.
 */
describe('migration: promotion staging', () => {
  const database = useTestDatabase();
  const { up, down } = MIGRATIONS[testDialect()];
  const migrationDb = () => database.current.db as unknown as Kysely<unknown>;

  const setUp = async () => {
    const { db } = database.current;
    const siteId = (
      await db.selectFrom('sites').select('id').where('is_primary', '=', true).executeTakeFirstOrThrow()
    ).id;
    const modelId = randomUUID();
    await db
      .insertInto('models')
      .values({ id: modelId, api_key: `m${modelId.slice(0, 8)}`, kind: 'collection', site_id: siteId })
      .execute();
    const set = await changeSetsRepository.insert({ site_id: siteId, title: 'Arrived' }, db);
    return { siteId, modelId, setId: set.id };
  };

  const waitingItem = (modelId: string, promotion: unknown) => ({
    change_set_id: '',
    kind: 'entry',
    entry_id: null,
    model_id: modelId,
    locale: 'en',
    action: 'publish',
    promotion,
  });

  it('lets a pulled item wait for its entry, but not an ordinary one, and keeps staged media', async () => {
    const { db } = database.current;
    const { modelId, setId } = await setUp();
    await changeSetItemsRepository.insertPromotionItems(
      setId,
      [
        {
          entryId: null,
          modelId,
          locale: 'en',
          action: 'publish',
          promotion: {
            data: { title: 'Hello' },
            expectedHash: null,
            source: { revisionId: null, createdAt: null },
            pulledBy: { type: 'admin', id: randomUUID() },
            newEntryId: randomUUID(),
          },
        },
      ],
      db,
    );
    await expect(
      db
        .insertInto('change_set_items')
        .values({ ...waitingItem(modelId, null), change_set_id: setId } as never)
        .execute(),
    ).rejects.toThrow();
    await db
      .updateTable('change_sets')
      .set({ promotion_media: JSON.stringify({ folders: [], assets: [] }) })
      .where('id', '=', setId)
      .execute();
    const row = await db
      .selectFrom('change_sets')
      .select('promotion_media')
      .where('id', '=', setId)
      .executeTakeFirstOrThrow();
    expect(row.promotion_media).toBeTruthy();
  });

  it('down deletes the waiting items and restores the earlier check; up again round-trips', async () => {
    const { db } = database.current;
    const { modelId, setId } = await setUp();
    await changeSetItemsRepository.insertPromotionItems(
      setId,
      [
        {
          entryId: null,
          modelId,
          locale: 'en',
          action: 'publish',
          promotion: {
            data: { title: 'Hello' },
            expectedHash: null,
            source: { revisionId: null, createdAt: null },
            pulledBy: { type: 'admin', id: randomUUID() },
            newEntryId: randomUUID(),
          },
        },
      ],
      db,
    );

    await down(migrationDb());
    expect(
      await db.selectFrom('change_set_items').select('id').where('change_set_id', '=', setId).execute(),
    ).toEqual([]);
    // The earlier check: no entry item without an entry, pulled or not.
    await expect(
      db
        .insertInto('change_set_items')
        .values({ ...waitingItem(modelId, JSON.stringify({ any: true })), change_set_id: setId } as never)
        .execute(),
    ).rejects.toThrow();

    await up(migrationDb());
    await down(migrationDb());
    await up(migrationDb());
    const columns = await db
      .selectFrom('change_sets')
      .select('promotion_media')
      .where('id', '=', setId)
      .execute();
    expect(columns).toEqual([{ promotion_media: null }]);
  });

  it('down queues the purge of the files sets still keep staged, so none is stranded', async () => {
    const { db } = database.current;
    const { setId } = await setUp();
    const asset = (key: string) => ({
      id: randomUUID(),
      storageDriver: 'local',
      storageKey: key,
      sizeBytes: 3,
    });
    await db
      .updateTable('change_sets')
      .set({
        promotion_media: JSON.stringify({
          folders: [],
          assets: [asset(`private/${setId}/a/one.png`), asset(`private/${setId}/b/two.png`)],
        }),
      })
      .where('id', '=', setId)
      .execute();

    await down(migrationDb());
    const jobs = await db
      .selectFrom('jobs')
      .select(['type', 'payload', 'idempotency_key'])
      .where('idempotency_key', '=', `media.purge:promotion:${setId}:down`)
      .execute();
    expect(jobs).toHaveLength(1);
    const payload = (
      typeof jobs[0]?.payload === 'string' ? JSON.parse(jobs[0].payload) : jobs[0]?.payload
    ) as {
      objects: Array<{ driver: string; key: string }>;
    };
    expect(jobs[0]?.type).toBe('media.purge');
    expect(payload.objects).toEqual([
      { driver: 'local', key: `private/${setId}/a/one.png` },
      { driver: 'local', key: `private/${setId}/b/two.png` },
    ]);
    await up(migrationDb());
  });
});
