import { MEDIA_SNIFF_SAMPLE_BYTES } from '../../constants/media.js';
import { AppError } from '../../helpers/appError.js';
import { readStream } from '../../media/checksum.js';
import { buildAssetKey, sanitizeFilename } from '../../media/keys.js';
import { sniffMediaType } from '../../media/sniff.js';
import { storeMediaFile, type MediaWriteTarget } from '../transfer/service.js';
import { openMediaFile, readError, type UpstreamConnection } from './client.js';
import type { PromotionMediaAssetRecord, StagedMediaAsset } from './format.js';

/**
 * The media files of a pull (plan promotion §7, security review H1). Each file the workspace lacks is downloaded
 * under a key this instance chooses (`private/<assetId>/<random>/<name>`, new for every pull, so two pulls never
 * share a file and one's cleanup never deletes another's), verified against the bundle's checksum and size,
 * held to the upload limit, and its type decided from its bytes as an upload's is (MEDIA_ALLOWED_TYPES and the
 * magic-byte sniff): a file that is not an allowed type is deleted and the pull fails. No asset row is written:
 * the set keeps the files (`change_sets.promotion_media`) and the ship creates the rows, so nothing serves,
 * lists or links them before the set ships.
 */
export type MediaTransfer = {
  target: MediaWriteTarget & { allowedTypes: readonly string[] };
  connection: UpstreamConnection;
  upstreamChangeSetId: string;
  /** Called with each key before its file is written, so a pull that dies mid-write still knows to delete it. */
  record: (storageKey: string) => Promise<void>;
};

const notAllowed = (asset: PromotionMediaAssetRecord, reason: string, detected: string | null) =>
  new AppError(
    415,
    'UNSUPPORTED_MEDIA_TYPE',
    `Media file ${asset.id} is not an allowed type (MEDIA_ALLOWED_TYPES); nothing was pulled`,
    { assetId: asset.id, reason, detected },
  );

/** The type the stored file's first bytes show, or the file deleted and the pull refused. */
const sniffStored = async (transfer: MediaTransfer, asset: PromotionMediaAssetRecord, key: string) => {
  const adapter = transfer.target.storage.active;
  const size = Math.min(asset.sizeBytes, MEDIA_SNIFF_SAMPLE_BYTES);
  const sample =
    size === 0
      ? Buffer.alloc(0)
      : await readStream(await adapter.getStream(key, { start: 0, end: size - 1 }), size);
  const sniffed =
    size === 0
      ? ({ ok: false, code: 'FILE_EMPTY', detected: null } as const)
      : await sniffMediaType(sample, asset.mimeType, transfer.target.allowedTypes);
  if (!sniffed.ok) {
    await adapter.delete(key);
    throw notAllowed(asset, sniffed.code, sniffed.detected ?? null);
  }
  return sniffed.mimeType;
};

/** Downloads, checks and stores one file; returns it as the set keeps it. */
const stageOne = async (
  transfer: MediaTransfer,
  asset: PromotionMediaAssetRecord,
): Promise<StagedMediaAsset> => {
  const filename = sanitizeFilename(asset.filename);
  const key = buildAssetKey('private', asset.id, filename);
  await transfer.record(key);
  const body = await openMediaFile(transfer.connection, transfer.upstreamChangeSetId, asset, asset.sizeBytes);
  await storeMediaFile(transfer.target, asset.id, body, {
    storageKey: key,
    sha256: asset.sha256,
    sizeBytes: asset.sizeBytes,
    mimeType: 'application/octet-stream',
  }).catch((error: unknown) => {
    body.destroy();
    throw readError(error);
  });
  return {
    id: asset.id,
    folderId: asset.folderId,
    storageDriver: transfer.target.storage.active.driver,
    storageKey: key,
    filename,
    mimeType: await sniffStored(transfer, asset, key),
    sizeBytes: asset.sizeBytes,
    sha256: asset.sha256,
    alt: asset.alt,
    caption: asset.caption,
    focalX: asset.focalX,
    focalY: asset.focalY,
    visibility: asset.visibility,
  };
};

/** Stages every file the plan says this workspace lacks, in bundle order. */
export const stageMedia = async (
  transfer: MediaTransfer,
  assets: readonly PromotionMediaAssetRecord[],
): Promise<StagedMediaAsset[]> => {
  const staged: StagedMediaAsset[] = [];
  for (const asset of assets) {
    staged.push(await stageOne(transfer, asset));
  }
  return staged;
};
