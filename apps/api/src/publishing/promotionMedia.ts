import type { Transaction } from 'kysely';
import { JOB_PRIORITY } from '../constants/jobPriorities.js';
import {
  MEDIA_EVENTS,
  MEDIA_JOB_MAX_ATTEMPTS,
  MEDIA_PROCESS_JOB,
  MEDIA_RELOCATE_JOB,
} from '../constants/media.js';
import { PROMOTION_ERRORS } from '../constants/promotion.js';
import { readStagedMedia, type StagedMedia } from '../content/promotion/format.js';
import { purgeStagedFiles } from '../content/promotion/stagedMedia.js';
import { OTHER_WORKSPACE_DETAIL } from '../content/transfer/classify.js';
import type { DB } from '../db/types.js';
import { AppError } from '../helpers/appError.js';
import { writeOutboxEvent } from '../jobs/outbox.js';
import { enqueueJob } from '../jobs/queue.js';
import * as changeSetsRepository from '../repositories/changeSets.js';
import type { ChangeSetRow } from '../repositories/changeSets.js';
import * as transferImportRepository from '../repositories/transferImport.js';
import { auditChangeSet, type ChangeSetServiceContext } from '../services/changeSets.js';
import { adminIdOf } from './principals.js';

/**
 * The media a pulled set brings (plan promotion §7, security review H1): staged by the pull under keys this
 * instance chose, with types its bytes showed, and held on the set (`promotion_media`) with no asset row, so
 * nothing serves, lists or links the files until the set ships. The ship creates the folders and asset rows in
 * its transaction (the shipper needs `media.write`), queues processing and, for a public asset, the move under
 * `public/`; a discard purges the files.
 */
const targetMoved = (message: string, details: Record<string, unknown>) =>
  new AppError(409, PROMOTION_ERRORS.targetMoved, message, details);

const createFolders = async (trx: Transaction<DB>, siteId: string, media: StagedMedia, stamp: string) => {
  const found = await transferImportRepository.findFolders(
    siteId,
    media.folders.map((folder) => folder.id),
    trx,
  );
  const taken = media.folders.find((folder) => found.otherSiteIds.has(folder.id));
  if (taken) {
    throw targetMoved(`Media folder ${taken.id}: ${OTHER_WORKSPACE_DETAIL}`, { folderId: taken.id });
  }
  const known = new Set([...found.ids, ...media.folders.map((folder) => folder.id)]);
  for (const folder of media.folders.filter((candidate) => !found.ids.has(candidate.id))) {
    await transferImportRepository.insertFolder(
      siteId,
      {
        id: folder.id,
        parentId: folder.parentId && known.has(folder.parentId) ? folder.parentId : null,
        name: folder.name,
        createdAt: stamp,
        updatedAt: stamp,
      },
      trx,
    );
  }
  return known;
};

/** Creates the asset rows of the files a pulled set staged; the same file already here is used as it is. */
export const createPulledMedia = async (
  context: ChangeSetServiceContext,
  trx: Transaction<DB>,
  row: ChangeSetRow,
): Promise<void> => {
  if (row.promotion_media === null) {
    return;
  }
  const media = readStagedMedia(row.promotion_media);
  if (media.assets.length > 0 && !(await context.permissions.canPerform(context.actor, 'media.write', trx))) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'This change set adds media files; shipping it needs a role that allows media.write',
    );
  }
  const stamp = new Date().toISOString();
  const folders = await createFolders(trx, context.site.id, media, stamp);
  const existing = new Map(
    (
      await transferImportRepository.findAssets(
        media.assets.map((asset) => asset.id),
        trx,
      )
    ).map((asset) => [asset.id, asset]),
  );
  const unused: Array<{ driver: string; key: string }> = [];
  for (const asset of media.assets) {
    const held = existing.get(asset.id);
    if (held && held.site_id !== context.site.id) {
      throw targetMoved(`Media file ${asset.id}: ${OTHER_WORKSPACE_DETAIL}`, { assetId: asset.id });
    }
    if (held && held.checksum_sha256 !== asset.sha256) {
      throw targetMoved(`Media file ${asset.id} exists here with another file since the pull`, {
        assetId: asset.id,
      });
    }
    if (held) {
      // Another set shipped the same file first: this set's copy is not needed.
      unused.push({ driver: asset.storageDriver, key: asset.storageKey });
      continue;
    }
    await transferImportRepository.insertAsset(
      {
        id: asset.id,
        site_id: context.site.id,
        folder_id: asset.folderId && folders.has(asset.folderId) ? asset.folderId : null,
        storage_driver: asset.storageDriver,
        storage_key: asset.storageKey,
        original_filename: asset.filename,
        mime_type: asset.mimeType,
        size_bytes: asset.sizeBytes,
        width: null,
        height: null,
        checksum_sha256: asset.sha256,
        alt: asset.alt,
        caption: asset.caption,
        focal_x: asset.focalX,
        focal_y: asset.focalY,
        visibility: asset.visibility,
        status: 'processing',
        created_at: stamp,
        updated_at: stamp,
        created_by: adminIdOf(context.actor),
      },
      trx,
    );
    await enqueueJob(
      {
        type: MEDIA_PROCESS_JOB,
        payload: { assetId: asset.id, storageKey: asset.storageKey },
        priority: JOB_PRIORITY.interactive,
        idempotencyKey: `${MEDIA_PROCESS_JOB}:${asset.storageKey}`,
        maxAttempts: MEDIA_JOB_MAX_ATTEMPTS,
      },
      trx,
    );
    if (asset.visibility === 'public') {
      // Staged under private/; it moves under public/ once processed, as a visibility change does.
      await enqueueJob(
        {
          type: MEDIA_RELOCATE_JOB,
          payload: { assetId: asset.id },
          idempotencyKey: `${MEDIA_RELOCATE_JOB}:${asset.id}:pulled`,
          maxAttempts: MEDIA_JOB_MAX_ATTEMPTS,
        },
        trx,
      );
    }
    await writeOutboxEvent(trx, {
      type: MEDIA_EVENTS.created,
      siteId: context.site.id,
      aggregateType: 'media_asset',
      aggregateId: asset.id,
      payload: { assetId: asset.id },
    });
  }
  await purgeStagedFiles(trx, unused, row.id);
  await changeSetsRepository.setPromotionMedia(row.id, null, trx);
  if (media.assets.length > 0) {
    await auditChangeSet(trx, context, row.id, 'promotion.media.create', {
      assets: media.assets.map((asset) => ({
        id: asset.id,
        filename: asset.filename,
        mimeType: asset.mimeType,
      })),
    });
  }
};
