import type { Kysely, Transaction } from 'kysely';
import { LOCK_NAMESPACE } from '../constants/lockKeys.js';
import { acquireXactLock, lockKeyFromId } from '../db/advisoryLocks.js';
import type { DB } from '../db/types.js';

/**
 * Reads the content write path makes under its locks (ADR 0002 transitional write policy): the active
 * versions to re-check at commit, and locale rows held so a locale cannot be deleted mid-write.
 */
export const findActiveVersions = (modelIds: readonly string[], siteId: string, trx: Transaction<DB>) =>
  trx
    .selectFrom('model_active_versions')
    // Only definitions the site may use (shared, or its own): a scope change that committed before the
    // lock was granted makes the definition read as gone, and the write is refused (plan site-schema).
    .innerJoin('models', 'models.id', 'model_active_versions.model_id')
    .select(['model_active_versions.model_id as model_id', 'model_active_versions.version as version'])
    .where('model_active_versions.model_id', 'in', modelIds)
    .where((eb) => eb.or([eb('models.site_id', 'is', null), eb('models.site_id', '=', siteId)]))
    // Nor one whose entries live in another workspace (plan shared-content, D5): the home is on a family's
    // root, which is among `modelIds` for every kind, so a home set before the lock refuses the write too.
    .where((eb) => eb.or([eb('models.home_site_id', 'is', null), eb('models.home_site_id', '=', siteId)]))
    .execute();

/**
 * The home workspaces of family roots, read under their shared model locks (plan shared-content, D8): a write
 * linking to shared entries re-checks that their home has not moved or been cleared since it validated.
 */
export const findHomes = (rootIds: readonly string[], trx: Transaction<DB>) =>
  trx
    .selectFrom('models')
    .select(['id', 'home_site_id'])
    .where('id', 'in', rootIds)
    .where('deleted_at', 'is', null)
    .execute();

/** Holds the locale rows until commit (FOR SHARE); returns the codes that exist. */
export const lockLocales = async (codes: readonly string[], trx: Transaction<DB>): Promise<string[]> => {
  if (codes.length === 0) {
    return [];
  }
  const rows = await trx
    .selectFrom('locales')
    .select('code')
    .where('code', 'in', codes)
    .orderBy('code')
    .forShare()
    .execute();
  return rows.map((row) => row.code);
};

/**
 * Serializes creates of a singleton's only entry on one site until commit (sites plan §H: a singleton has
 * one entry per site, so creates on different sites never wait for each other).
 */
export const lockSingleton = (modelId: string, siteId: string, trx: Transaction<DB>) =>
  acquireXactLock(trx, LOCK_NAMESPACE.singletons, lockKeyFromId(`${modelId}:${siteId}`));

/**
 * Entry rows held FOR SHARE until commit, in ID order (plan shared-content, D8): a write linking to another
 * workspace's shared entries, so the home's delete (which locks the row FOR UPDATE) waits for it, or it waits
 * for the delete and then reads the entry as deleted.
 */
export const lockEntries = (ids: readonly string[], trx: Transaction<DB>) =>
  trx
    .selectFrom('entries')
    .select(['id', 'deleted_at'])
    .where('id', 'in', ids)
    .orderBy('id')
    .forShare()
    .execute();

/**
 * Live media assets of one site among `ids` (another site's asset reads as missing), held FOR SHARE until commit: an asset cannot be deleted (package G locks it
 * FOR UPDATE and counts references) between this check and the reference rows this write adds.
 */
export const lockLiveMedia = (ids: readonly string[], siteId: string, trx: Transaction<DB>) =>
  ids.length === 0
    ? Promise.resolve([])
    : trx
        .selectFrom('media_assets')
        .select(['id', 'mime_type'])
        .where('id', 'in', ids)
        .where('site_id', '=', siteId)
        .where('deleted_at', 'is', null)
        .orderBy('id')
        .forShare()
        .execute();

/** Live media assets of one site among `ids`, without a lock (read-only checks such as the publish pre-flight). */
export const findLiveMedia = (
  ids: readonly string[],
  siteId: string,
  executor: Kysely<DB> | Transaction<DB>,
) =>
  ids.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('media_assets')
        .select(['id', 'mime_type'])
        .where('id', 'in', ids)
        .where('site_id', '=', siteId)
        .where('deleted_at', 'is', null)
        .execute();
