import type { Kysely, Transaction } from 'kysely';
import { MEDIA_JOB_MAX_ATTEMPTS, MEDIA_PURGE_JOB } from '../../constants/media.js';
import { PROMOTION_ERRORS } from '../../constants/promotion.js';
import type { DB } from '../../db/types.js';
import { AppError } from '../../helpers/appError.js';
import { enqueueJob } from '../../jobs/queue.js';
import * as changeSetsRepository from '../../repositories/changeSets.js';
import type { ChangeSetRow } from '../../repositories/changeSets.js';
import * as promotionPullRepository from '../../repositories/promotionPull.js';
import { readStagedMedia, type StagedMedia } from './format.js';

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

type Executor = Kysely<DB> | Transaction<DB>;

/** The bytes of the files a set keeps staged. */
export const stagedBytesOf = (media: StagedMedia): number =>
  media.assets.reduce((total, asset) => total + asset.sizeBytes, 0);

/** The bytes every set of a workspace keeps staged now. */
export const stagedBytesOnSite = async (siteId: string, executor: Executor): Promise<number> =>
  (await promotionPullRepository.listStagedMediaOnSite(siteId, executor)).reduce<number>(
    (total, stored) => total + stagedBytesOf(readStagedMedia(stored)),
    0,
  );

/**
 * Refuses a pull whose files would take the workspace's staged bytes past PROMOTION_STAGED_MAX_BYTES (staged
 * files count against nothing else until their set ships or is discarded). Checked before any file is
 * downloaded, with the sizes the bundle declares (each download is capped at its declared size), and again
 * when the set is created.
 */
export const assertStagedRoom = async (
  executor: Executor,
  input: { siteId: string; adding: number; limit: number },
): Promise<void> => {
  if (input.adding === 0) {
    return;
  }
  const held = await stagedBytesOnSite(input.siteId, executor);
  if (held + input.adding > input.limit) {
    throw new AppError(
      413,
      PROMOTION_ERRORS.stagedLimit,
      `This pull would stage ${input.adding} bytes of media files, and this workspace already holds ${held} ` +
        `bytes staged in pulled change sets that have not shipped (PROMOTION_STAGED_MAX_BYTES is ${input.limit}). ` +
        'Ship or discard pulled change sets first.',
      { adding: input.adding, held, limit: input.limit },
    );
  }
};
