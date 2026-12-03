import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { PROMOTION_ERRORS } from '../src/constants/promotion.js';
import { assertStagedRoom } from '../src/content/promotion/stagedMedia.js';
import type { DB } from '../src/db/types.js';
import * as changeSetsRepository from '../src/repositories/changeSets.js';
import { lockStagedMediaOnSite } from '../src/repositories/promotionPull.js';
import { dialectSkipReason, isMysqlRun, withSkipReason } from './helpers/dialect.js';
import { useTestDatabase } from './helpers/testDatabase.js';
import { waitFor } from './helpers/waitFor.js';

const skip = dialectSkipReason(import.meta.url);

/** Transactions of this database waiting for a lock that the staged-media lock stands for. */
const waitingLocks = async (db: Kysely<DB>): Promise<number> => {
  const { rows } = isMysqlRun()
    ? await sql<{ n: number | string }>`select count(*) as n from performance_schema.data_locks
        where object_schema = database() and object_name = 'advisory_locks' and lock_status = 'WAITING'`.execute(
        db,
      )
    : await sql<{ n: number }>`select count(*)::int as n from pg_locks
        where locktype = 'advisory' and not granted
        and database = (select oid from pg_database where datname = current_database())`.execute(db);
  return Number(rows[0]?.n ?? 0);
};

const stagedMedia = (sizeBytes: number) =>
  JSON.stringify({
    folders: [],
    assets: [
      {
        id: randomUUID(),
        folderId: null,
        storageDriver: 'local',
        storageKey: `promotion/${randomUUID()}`,
        filename: 'file.bin',
        mimeType: 'application/octet-stream',
        sizeBytes,
        sha256: 'a'.repeat(64),
        alt: '',
        caption: '',
        focalX: null,
        focalY: null,
        visibility: 'private',
      },
    ],
  });

/**
 * Two pulls creating their sets side by side (security review L-B): the second waits for the first to commit,
 * then counts its files, so together they never pass PROMOTION_STAGED_MAX_BYTES.
 */
describe.skipIf(skip)(withSkipReason('the staged-media cap under concurrent pulls', skip), () => {
  const database = useTestDatabase();

  it('lets only one of two concurrent pulls past the cap', async () => {
    const { db } = database.current;
    const siteId = (
      await db.selectFrom('sites').select('id').where('is_primary', '=', true).executeTakeFirstOrThrow()
    ).id;
    const first = await changeSetsRepository.insert({ site_id: siteId, title: 'First pull' }, db);
    const second = await changeSetsRepository.insert({ site_id: siteId, title: 'Second pull' }, db);
    const room = { siteId, adding: 60, limit: 100 };

    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let written: () => void = () => undefined;
    const firstWrote = new Promise<void>((resolve) => {
      written = resolve;
    });
    const firstPull = db.transaction().execute(async (trx) => {
      await lockStagedMediaOnSite(siteId, trx);
      await assertStagedRoom(trx, room);
      await changeSetsRepository.setPromotionMedia(first.id, stagedMedia(room.adding), trx);
      written();
      await held;
    });
    await firstWrote;
    const secondPull = db
      .transaction()
      .execute(async (trx) => {
        await lockStagedMediaOnSite(siteId, trx);
        await assertStagedRoom(trx, room);
        await changeSetsRepository.setPromotionMedia(second.id, stagedMedia(room.adding), trx);
      })
      .then(
        () => 'passed',
        (error: unknown) => error,
      );
    await waitFor(async () => (await waitingLocks(db)) > 0, {
      description: 'the second pull waits for the first one to commit',
    });
    release();
    await firstPull;
    expect(await secondPull).toMatchObject({
      code: PROMOTION_ERRORS.stagedLimit,
      details: { adding: 60, held: 60, limit: 100 },
    });
  });
});
