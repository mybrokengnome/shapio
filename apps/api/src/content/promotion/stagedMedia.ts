import type { Transaction } from 'kysely';
import { MEDIA_JOB_MAX_ATTEMPTS, MEDIA_PURGE_JOB } from '../../constants/media.js';
import type { DB } from '../../db/types.js';
import { enqueueJob } from '../../jobs/queue.js';
import * as changeSetsRepository from '../../repositories/changeSets.js';
import type { ChangeSetRow } from '../../repositories/changeSets.js';
import { readStagedMedia } from './format.js';

/**
 * Staged files of a pulled set (`change_sets.promotion_media`) that are no longer needed are purged by a job
 * queued in the same transaction, so a crash between the decision and the deletion loses nothing.
 */
export const purgeStagedFiles = async (
  trx: Transaction<DB>,
  objects: ReadonlyArray<{ driver: string; key: string }>,
  setId: string,
): Promise<void> => {
  if (objects.length === 0) {
    return;
  }
  await enqueueJob(
    {
      type: MEDIA_PURGE_JOB,
      payload: { objects },
      idempotencyKey: `${MEDIA_PURGE_JOB}:promotion:${setId}:${objects[0]?.key ?? ''}`,
      maxAttempts: MEDIA_JOB_MAX_ATTEMPTS,
    },
    trx,
  );
};

/** A discarded pulled set's staged files: purged, and the set keeps none. */
export const discardStagedMedia = async (trx: Transaction<DB>, row: ChangeSetRow): Promise<void> => {
  if (row.promotion_media === null) {
    return;
  }
  const media = readStagedMedia(row.promotion_media);
  await purgeStagedFiles(
    trx,
    media.assets.map((asset) => ({ driver: asset.storageDriver, key: asset.storageKey })),
    row.id,
  );
  await changeSetsRepository.setPromotionMedia(row.id, null, trx);
};
