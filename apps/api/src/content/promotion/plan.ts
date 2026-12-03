import { PROMOTION_MAX_MEDIA_FILES } from '../../constants/promotion.js';
import { AppError } from '../../helpers/appError.js';
import { isMimeTypeAllowed } from '../../media/sniff.js';
import { hasUnrestrictedGrant } from '../../permissions/unrestrictedGrant.js';
import * as publicationsRepository from '../../repositories/publications.js';
import * as transferImportRepository from '../../repositories/transferImport.js';
import { olderClientsOf, type OlderClientsReview } from '../../services/changeSetReviewOlderClients.js';
import type { ChangeSetServiceContext } from '../../services/changeSets.js';
import { createFullReadOf } from '../../services/entryReadAccess.js';
import { assertCanCreate, assertCanManage } from '../../services/schemaAccess.js';
import { assertWritable } from '../../services/schemaDefinitions.js';
import { OTHER_WORKSPACE_DETAIL } from '../transfer/classify.js';
import type {
  PromotedFrom,
  PromotionMediaAssetRecord,
  PromotionMediaFolderRecord,
  PromotionOverwrite,
} from './format.js';
import type { ParsedBundle } from './parse.js';
import { bundleTooLarge } from './parse.js';
import { planDefinitions, type DefinitionPlanItem, type DraftWrite } from './planDefinitions.js';
import { planEntries, type EntryPlanItem, type EntryWrite } from './planEntries.js';
import { maskPlanView } from './planMasking.js';

/**
 * A pull's plan, used by the dry run and by the pull job before it writes anything:
 * definitions, entries, media, the rights the puller lacks, the acknowledgements the ship will ask for, what
 * the changes mean for clients on older schema versions, and this workspace's state. Read-only. `view` is what the dry run returns and the promotion row keeps; `work`
 * is what the pull's creating step writes when the plan has no conflict and no refused right.
 */
type MediaConflictReason = 'otherWorkspace' | 'checksum' | 'typeNotAllowed';

export type PromotionPlanView = {
  upstream: {
    url: string;
    siteKey: string;
    shapioVersion: string;
    schemaVersion: string;
    changeSet: {
      id: string;
      title: string;
      description: string;
      shippedSeq: number;
      shippedAt: string;
      promotedFrom: PromotedFrom | null;
    };
  };
  bundleDigest: string;
  definitions: DefinitionPlanItem[];
  entries: EntryPlanItem[];
  media: {
    files: Array<{ assetId: string; filename: string; mimeType: string; sizeBytes: number }>;
    folders: number;
    conflicts: Array<{ assetId: string; reason: MediaConflictReason; detail: string | null }>;
  };
  permissions: { refused: RefusedRight[] };
  acknowledgements: { breaking: boolean; destructive: boolean };
  /** Clients still reading an older schema version, and what the set's changes mean for them (as in a review). */
  olderClients: OlderClientsReview;
  target: {
    schemaVersion: number;
    snapshot: number;
    openSetsTouchingSameDefinitions: Array<{ id: string; title: string; definitionId: string }>;
  };
  /** Conflicts not covered by an overwrite (definitions, entries, media). */
  conflicts: number;
  /** Nothing in the way: the pull can create the set. */
  ok: boolean;
};

type RefusedRight = {
  kind: 'model' | 'definition' | 'schema';
  id: string | null;
  apiKey: string | null;
  action: string;
  message: string;
};

export type PromotionWork = {
  drafts: DraftWrite[];
  folders: PromotionMediaFolderRecord[];
  assets: PromotionMediaAssetRecord[];
  entries: EntryWrite[];
};

export type PromotionPlan = { view: PromotionPlanView; work: PromotionWork };

export type PlanInput = {
  bundle: ParsedBundle;
  overwrite: readonly PromotionOverwrite[];
  maxUploadBytes: number;
  /** MEDIA_ALLOWED_TYPES: a bundle file of another declared type is a conflict (the pull sniffs it again). */
  allowedTypes: readonly string[];
  /**
   * The upstream set's key here: a set that already holds it (an earlier attempt of this pull) is not another
   * set creating the same entries; the creating step's key check handles it.
   */
  promotionKey: string;
  /** The key pins are made with (`PublishingRuntime.promotionPinKey`): the dry run's and the job's agree. */
  pinKey: Buffer;
};

/** Parents before children (bundle order may not be); a folder whose parent is unknown stays at the root. */
const foldersInOrder = (folders: readonly PromotionMediaFolderRecord[]) => {
  const pending = new Map(folders.map((folder) => [folder.id, folder]));
  const ordered: PromotionMediaFolderRecord[] = [];
  const visit = (folder: PromotionMediaFolderRecord, path: Set<string>) => {
    if (!pending.has(folder.id) || path.has(folder.id)) {
      return;
    }
    path.add(folder.id);
    const parent = folder.parentId ? pending.get(folder.parentId) : undefined;
    if (parent) {
      visit(parent, path);
    }
    pending.delete(folder.id);
    ordered.push(folder);
  };
  folders.forEach((folder) => visit(folder, new Set()));
  return ordered;
};

/**
 * The bundle's files against this workspace. Files are stored under keys this instance makes (the upstream's
 * keys are never used), so an asset already here is the same file when its checksum matches; a declared type
 * this instance does not accept is a conflict (the pull still sniffs each file it stores).
 */
const planMedia = async (
  context: ChangeSetServiceContext,
  bundle: ParsedBundle,
  limits: Pick<PlanInput, 'maxUploadBytes' | 'allowedTypes'>,
) => {
  const { maxUploadBytes } = limits;
  const tooBig = bundle.assets.find((asset) => asset.sizeBytes > maxUploadBytes);
  if (tooBig || bundle.assets.length > PROMOTION_MAX_MEDIA_FILES) {
    throw bundleTooLarge(
      tooBig
        ? `Media file ${tooBig.id} is larger than MEDIA_MAX_UPLOAD_BYTES (${maxUploadBytes})`
        : `The bundle has more than ${PROMOTION_MAX_MEDIA_FILES} media files`,
    );
  }
  const existing = new Map(
    (
      await transferImportRepository.findAssets(
        bundle.assets.map((asset) => asset.id),
        context.db,
      )
    ).map((row) => [row.id, row]),
  );
  const conflicts: PromotionPlanView['media']['conflicts'] = [];
  const assets: PromotionMediaAssetRecord[] = [];
  for (const asset of bundle.assets) {
    const held = existing.get(asset.id);
    if (held && held.site_id !== context.site.id) {
      conflicts.push({ assetId: asset.id, reason: 'otherWorkspace', detail: OTHER_WORKSPACE_DETAIL });
    } else if (held && held.checksum_sha256 !== asset.sha256) {
      conflicts.push({
        assetId: asset.id,
        reason: 'checksum',
        detail: 'this workspace has another file under this asset ID',
      });
    } else if (!held && !isMimeTypeAllowed(asset.mimeType, limits.allowedTypes)) {
      conflicts.push({
        assetId: asset.id,
        reason: 'typeNotAllowed',
        detail: `${asset.mimeType} is not in MEDIA_ALLOWED_TYPES here`,
      });
    } else if (!held) {
      assets.push(asset);
    }
  }
  const folderIds = await transferImportRepository.findFolders(
    context.site.id,
    bundle.folders.map((folder) => folder.id),
    context.db,
  );
  for (const folder of bundle.folders.filter((candidate) => folderIds.otherSiteIds.has(candidate.id))) {
    conflicts.push({
      assetId: folder.id,
      reason: 'otherWorkspace',
      detail: `folder: ${OTHER_WORKSPACE_DETAIL}`,
    });
  }
  const folders = foldersInOrder(
    bundle.folders.filter(
      (folder) => !folderIds.ids.has(folder.id) && !folderIds.otherSiteIds.has(folder.id),
    ),
  );
  return { conflicts, assets, folders };
};

const forbiddenMessage = (error: unknown) => {
  if (
    error instanceof AppError &&
    (error.statusCode === 403 || error.statusCode === 423 || error.statusCode === 409)
  ) {
    return error.message;
  }
  throw error;
};

/** Rights the definitions need: managing each existing one, creating each new one in its scope. */
const refusedForDefinitions = async (context: ChangeSetServiceContext, drafts: readonly DraftWrite[]) => {
  const refused: RefusedRight[] = [];
  if (drafts.length > 0) {
    await assertWritable(context).catch((error: unknown) =>
      refused.push({
        kind: 'schema',
        id: null,
        apiKey: null,
        action: 'schema',
        message: forbiddenMessage(error),
      }),
    );
  }
  for (const draft of drafts) {
    const check =
      draft.baseVersion === null
        ? assertCanCreate(context, draft.shared ? null : context.site.id)
        : assertCanManage(context, draft.definitionId);
    await check.catch((error: unknown) =>
      refused.push({
        kind: 'definition',
        id: draft.definitionId,
        apiKey: draft.apiKey,
        action: draft.baseVersion === null ? 'schema.create' : 'schemaManage',
        message: forbiddenMessage(error),
      }),
    );
  }
  return refused;
};

/**
 * Every model the set touches needs unrestricted read and write grants (no field list, no row condition): a
 * puller writes every field, and sees what the plan says about every entry.
 */
const refusedForModels = async (context: ChangeSetServiceContext, entries: readonly EntryPlanItem[]) => {
  const refused: RefusedRight[] = [];
  const models = new Map(entries.map((entry) => [entry.modelId, entry]));
  const fullReadOf = createFullReadOf(context);
  for (const [modelId, entry] of models) {
    if (!(await fullReadOf(modelId))) {
      refused.push({
        kind: 'model',
        id: modelId,
        apiKey: entry.modelApiKey,
        action: 'read',
        message: 'Pulling needs a read grant on every field of this model, with no row condition',
      });
    }
    const policy = await context.permissions.evaluate(context.actor, { action: 'update', modelId });
    const unrestricted =
      hasUnrestrictedGrant(policy, 'write') && policy.rowFilter === null && policy.rowWriteMasks === null;
    if (!unrestricted) {
      refused.push({
        kind: 'model',
        id: modelId,
        apiKey: entry.modelApiKey,
        action: 'update',
        message: 'Pulling needs a write grant on every field of this model, with no row condition',
      });
    }
    const creates = entries.some(
      (candidate) => candidate.modelId === modelId && candidate.status === 'added',
    );
    if (
      creates &&
      !(await context.permissions.evaluate(context.actor, { action: 'create', modelId })).allowed
    ) {
      refused.push({
        kind: 'model',
        id: modelId,
        apiKey: entry.modelApiKey,
        action: 'create',
        message: 'Pulling new entries of this model needs create permission on it',
      });
    }
  }
  return refused;
};

const upstreamOf = (bundle: ParsedBundle): PromotionPlanView['upstream'] => ({
  url: bundle.header.upstream.url,
  siteKey: bundle.header.upstream.siteKey,
  shapioVersion: bundle.header.shapioVersion,
  schemaVersion: bundle.header.upstream.schemaVersion,
  changeSet: bundle.header.changeSet,
});

/** Plans a parsed bundle against this workspace (see the module comment). */
export const planPromotion = async (
  context: ChangeSetServiceContext,
  input: PlanInput,
): Promise<PromotionPlan> => {
  const { bundle } = input;
  const definitions = await planDefinitions(context, bundle.definitions, input.overwrite, input.pinKey);
  const media = await planMedia(context, bundle, input);
  const entries = await planEntries(context, {
    entries: bundle.entries,
    proposed: definitions.proposed,
    overwrite: input.overwrite,
    bundleAssetIds: new Set(bundle.assets.map((asset) => asset.id)),
    bundleMediaNames: new Map(media.assets.map((asset) => [asset.id, asset.filename])),
    promotionKey: input.promotionKey,
    pinKey: input.pinKey,
  });
  const refused = [
    ...(await refusedForDefinitions(context, definitions.drafts)),
    ...(await refusedForModels(context, entries.items)),
  ];
  // An entry stored here under another model the caller may not read in full: its item is `restricted` too.
  if (
    entries.items.some((item) => item.status === 'restricted') &&
    !refused.some((right) => right.action === 'read')
  ) {
    refused.push({
      kind: 'model',
      id: null,
      apiKey: null,
      action: 'read',
      message: 'Pulling needs a read grant on every field of every entry the change set touches here',
    });
  }
  const conflicts =
    definitions.items.filter((item) => item.action === 'conflict').length +
    entries.items.filter((item) => item.status === 'conflict').length +
    media.conflicts.length;
  const view: PromotionPlanView = {
    upstream: upstreamOf(bundle),
    bundleDigest: bundle.digest,
    definitions: definitions.items,
    entries: entries.items,
    media: {
      files: media.assets.map((asset) => ({
        assetId: asset.id,
        filename: asset.filename,
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
      })),
      folders: media.folders.length,
      conflicts: media.conflicts,
    },
    permissions: { refused },
    acknowledgements: {
      breaking: definitions.items.some((item) => item.action !== 'conflict' && item.breaking),
      destructive: definitions.items.some((item) => item.action !== 'conflict' && item.destructive),
    },
    olderClients: await olderClientsOf({
      db: context.db,
      permissions: context.permissions,
      actor: context.actor,
      current: context.snapshot,
      proposed: definitions.proposed,
      definitionIds: definitions.changedIds,
      siteId: context.site.id,
    }),
    target: {
      schemaVersion: context.snapshot.version,
      snapshot: await publicationsRepository.currentSeq(context.site.id, context.db),
      openSetsTouchingSameDefinitions: definitions.otherSets,
    },
    conflicts,
    ok: conflicts === 0 && refused.length === 0,
  };
  return {
    view: await maskPlanView(context, view),
    work: {
      drafts: definitions.drafts,
      folders: media.folders,
      assets: media.assets,
      entries: entries.writes,
    },
  };
};
