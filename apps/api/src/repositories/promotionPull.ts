import type { Kysely, Transaction } from 'kysely';
import { LOCK_NAMESPACE } from '../constants/lockKeys.js';
import { acquireXactLock, lockKeyFromId } from '../db/advisoryLocks.js';
import { db } from '../db/index.js';
import type { DB } from '../db/types.js';

type Executor = Kysely<DB> | Transaction<DB>;

/**
 * Lookups and cleanups of pulling change sets (plan promotion) that span tables the feature's own repositories
 * do not own: the local sets holding upstream sets' keys, the entries pulled sets will create, and the media
 * files a failed pull left behind.
 */

/**
 * Serializes the creation of pulled sets on one workspace until commit, so the staged-media total each one
 * checks includes the others (security review L-B).
 */
export const lockStagedMediaOnSite = (siteId: string, trx: Transaction<DB>) =>
  acquireXactLock(trx, LOCK_NAMESPACE.stagedPromotionMedia, lockKeyFromId(siteId));

/** IDs per lookup query, well under every dialect's bound-parameter limit. */
const CHUNK = 1000;

/** The local sets holding any of these promotion keys on one workspace. */
export const findSetsByPromotionKeys = async (
  siteId: string,
  keys: readonly string[],
  executor: Executor = db,
) => {
  const found: Array<{ id: string; status: string; promotion_key: string | null }> = [];
  for (let start = 0; start < keys.length; start += CHUNK) {
    found.push(
      ...(await executor
        .selectFrom('change_sets')
        .select(['id', 'status', 'promotion_key'])
        .where('site_id', '=', siteId)
        .where('promotion_key', 'in', keys.slice(start, start + CHUNK))
        .execute()),
    );
  }
  return found;
};

/** Change set states whose items still have to ship. */
const UNSHIPPED_SET_STATUSES = ['open', 'scheduled', 'shipping', 'failed'] as const;

/**
 * Pulled items, in sets of any workspace that have not shipped, that create their entry when they ship (no
 * `entry_id` yet; `promotion.newEntryId` names it).
 */
export const listPendingNewEntryItems = (executor: Executor = db) =>
  executor
    .selectFrom('change_set_items as i')
    .innerJoin('change_sets as s', 's.id', 'i.change_set_id')
    .select(['i.promotion', 's.id as change_set_id', 's.title', 's.site_id', 's.promotion_key'])
    .where('i.kind', '=', 'entry')
    .where('i.entry_id', 'is', null)
    .where('i.promotion', 'is not', null)
    .where('s.status', 'in', UNSHIPPED_SET_STATUSES)
    .execute();

/** The storage keys among `keys` that some asset row (any workspace, deleted or not) points at. */
export const findClaimedStorageKeys = async (keys: readonly string[], executor: Executor = db) => {
  const claimed = new Set<string>();
  for (let start = 0; start < keys.length; start += CHUNK) {
    const rows = await executor
      .selectFrom('media_assets')
      .select('storage_key')
      .where('storage_key', 'in', keys.slice(start, start + CHUNK))
      .execute();
    rows.forEach((row) => claimed.add(row.storage_key));
  }
  return claimed;
};

/**
 * Ended pulls (failed, canceled, refused, or done) last changed before `before` that still list written media
 * files, after `afterId` (keyset), for the media sweep. A done pull lists files only when its run stopped
 * between creating the set and forgetting them.
 */
export const listEndedBefore = (
  before: Date,
  afterId: string | null,
  limit: number,
  executor: Executor = db,
) =>
  executor
    .selectFrom('promotions')
    .select(['id', 'media_written', 'change_set_id'])
    .where('status', 'in', ['failed', 'canceled', 'refused', 'done'])
    .where('updated_at', '<', before)
    .$if(afterId !== null, (qb) => qb.where('id', '>', afterId as string))
    .orderBy('id')
    .limit(limit)
    .execute();

/** The staged media of a pulled set (`promotion_media`), if it still keeps any. */
export const findStagedMedia = async (changeSetId: string, executor: Executor = db) =>
  (
    await executor
      .selectFrom('change_sets')
      .select('promotion_media')
      .where('id', '=', changeSetId)
      .executeTakeFirst()
  )?.promotion_media ?? null;

/** Empties a pull's list of written media files (after the files were deleted). */
export const clearMediaWritten = (id: string, executor: Executor = db) =>
  executor
    .updateTable('promotions')
    .set({ media_written: JSON.stringify([]) })
    .where('id', '=', id)
    .execute();

/** The staged media of every set of a workspace that still keeps some (`promotion_media`), for the staging cap. */
export const listStagedMediaOnSite = async (siteId: string, executor: Executor = db) =>
  (
    await executor
      .selectFrom('change_sets')
      .select('promotion_media')
      .where('site_id', '=', siteId)
      .where('promotion_media', 'is not', null)
      .execute()
  ).map((row) => row.promotion_media);
