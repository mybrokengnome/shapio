import type { Transaction } from 'kysely';
import { PROMOTION_ERRORS } from '../../constants/promotion.js';
import { CHANGE_SET_EVENTS } from '../../constants/publishing.js';
import type { Database } from '../../db/index.js';
import { isUniqueViolation } from '../../db/sql/errors.js';
import type { DB } from '../../db/types.js';
import { AppError } from '../../helpers/appError.js';
import { describeError } from '../../helpers/errors.js';
import { writeOutboxEvent } from '../../jobs/outbox.js';
import type { JobLogger } from '../../jobs/types.js';
import { withVisibility } from '../../media/keys.js';
import type { MediaStorage } from '../../media/types.js';
import type { Principal } from '../../permissions/types.js';
import { adminIdOf, tokenIdOf } from '../../publishing/principals.js';
import * as changeSetItemsRepository from '../../repositories/changeSetItems.js';
import * as changeSetsRepository from '../../repositories/changeSets.js';
import type { ChangeSetRow } from '../../repositories/changeSets.js';
import * as promotionPullRepository from '../../repositories/promotionPull.js';
import * as promotionsRepository from '../../repositories/promotions.js';
import type { PromotionRow } from '../../repositories/promotions.js';
import * as schemaDraftsRepository from '../../repositories/schemaDrafts.js';
import { actorColumns } from '../../schema/planner/actor.js';
import { auditChangeSet, type ChangeSetServiceContext } from '../../services/changeSets.js';
import { stageBundle } from '../transfer/bundleFile.js';
import {
  assertSameVersion,
  fetchCapabilities,
  openBundle,
  plainErrorText,
  readError,
  type UpstreamConnection,
} from './client.js';
import {
  readStagedMedia,
  readPromotedFrom,
  type PromotionActor,
  type StagedMedia,
  type StagedMediaAsset,
} from './format.js';
import { promotionKeyOf } from './hash.js';
import { readPromotionBundle, type ParsedBundle } from './parse.js';
import type { PromotionWork } from './plan.js';
import { provenanceOf, type PullEnvironment } from './provenance.js';
import { assertStagedRoom } from './stagedMedia.js';

/**
 * The pull itself (plan promotion §7): the bundle fetched from the upstream and checked, the media files this
 * workspace lacks downloaded, and in one transaction the arrived set with everything it holds. Nothing goes
 * live here: the set arrives open and ships through this workspace's own flow.
 */

export type { PullEnvironment };

const workspaceMismatch = (expected: string, found: string) =>
  new AppError(
    409,
    PROMOTION_ERRORS.upstreamFailed,
    `The read token belongs to the upstream workspace "${plainErrorText(found).slice(0, 64)}", not "${expected}"`,
    { check: 'workspace' },
  );

/** Checks the upstream (version, workspace) and returns its capabilities. */
export const checkUpstream = async (connection: UpstreamConnection) => {
  const capabilities = await fetchCapabilities(connection);
  assertSameVersion(capabilities.shapioVersion);
  if (capabilities.workspace.key !== connection.siteKey) {
    throw workspaceMismatch(connection.siteKey, capabilities.workspace.key);
  }
  return capabilities;
};

/**
 * Downloads a shipped set's bundle to a temporary file (capped while it streams), then reads and checks it:
 * every record, every cap, and that it is the set asked for, from the workspace asked for.
 */
export const downloadBundle = async (
  connection: UpstreamConnection,
  changeSetId: string,
): Promise<ParsedBundle> => {
  await checkUpstream(connection);
  const staged = await openBundle(connection, changeSetId)
    .then(stageBundle)
    .catch((error: unknown) => {
      throw readError(error);
    });
  try {
    const bundle = await readPromotionBundle(staged.open(), connection.maxBundleBytes);
    if (bundle.header.changeSet.id.toLowerCase() !== changeSetId.toLowerCase()) {
      throw new AppError(
        502,
        PROMOTION_ERRORS.upstreamFailed,
        'The upstream sent the bundle of another change set',
      );
    }
    if (bundle.header.upstream.siteKey !== connection.siteKey) {
      throw workspaceMismatch(connection.siteKey, bundle.header.upstream.siteKey);
    }
    return bundle;
  } finally {
    await staged.remove();
  }
};

/**
 * Deletes the files among `keys` that no asset row points at (under either visibility prefix) and that `kept`
 * does not hold (a set's staged files). A file that cannot be deleted is logged and left for the retention sweep.
 */
export const removeUnclaimedMedia = async (
  database: Database,
  storage: MediaStorage,
  keys: readonly string[],
  log: Pick<JobLogger, 'warn'>,
  kept: ReadonlySet<string> = new Set(),
) => {
  const candidates = keys.filter((key) => !kept.has(key));
  const claimed = await promotionPullRepository.findClaimedStorageKeys(
    candidates.flatMap((key) => [key, withVisibility(key, 'public'), withVisibility(key, 'private')]),
    database,
  );
  let removed = 0;
  for (const key of candidates) {
    if (
      [key, withVisibility(key, 'public'), withVisibility(key, 'private')].some((form) => claimed.has(form))
    ) {
      continue;
    }
    try {
      await storage.active.delete(key);
      removed += 1;
    } catch (error) {
      log.warn({ err: describeError(error), key }, 'could not remove a media file of a failed pull');
    }
  }
  return removed;
};

/** The storage keys a pulled set still keeps staged (none once it shipped or was discarded). */
const stagedKeysOf = async (database: Database, changeSetId: string | null): Promise<Set<string>> => {
  const stored = changeSetId ? await promotionPullRepository.findStagedMedia(changeSetId, database) : null;
  return new Set(stored === null ? [] : readStagedMedia(stored).assets.map((asset) => asset.storageKey));
};

const SWEEP_PAGE = 200;

/** The retention sweep: leftover files of pulls that ended before `before`, never a file a set keeps. */
export const sweepEndedPullMedia = async (
  database: Database,
  storage: MediaStorage,
  before: Date,
  { signal, log }: { signal: AbortSignal; log: JobLogger },
) => {
  let removed = 0;
  let afterId: string | null = null;
  for (;;) {
    const rows = await promotionPullRepository.listEndedBefore(before, afterId, SWEEP_PAGE, database);
    for (const row of rows) {
      const keys = Array.isArray(row.media_written) ? (row.media_written as string[]) : [];
      if (keys.length > 0) {
        const kept = await stagedKeysOf(database, row.change_set_id);
        removed += await removeUnclaimedMedia(database, storage, keys, log, kept);
        await promotionPullRepository.clearMediaWritten(row.id, database);
      }
    }
    afterId = rows.at(-1)?.id ?? afterId;
    if (rows.length < SWEEP_PAGE || signal.aborted) {
      return removed;
    }
  }
};

// ---- Creating the arrived set ----

export const pulledByOf = (actor: Principal): PromotionActor => {
  const admin = adminIdOf(actor);
  const token = tokenIdOf(actor);
  if (admin) {
    return { type: 'admin', id: admin };
  }
  if (token) {
    return { type: 'token', id: token };
  }
  throw new AppError(403, 'FORBIDDEN', 'Only an admin user or an admin token can pull a change set');
};

/**
 * The upstream set is held here already; `changeSetId` names the set holding it when known (a concurrent
 * insert losing the unique key race cannot read it inside its failed transaction, so it is omitted).
 */
export const alreadyPulled = (changeSetId?: string) =>
  new AppError(
    409,
    PROMOTION_ERRORS.alreadyPulled,
    'This change set was already pulled into this workspace',
    changeSetId === undefined ? undefined : { changeSetId },
  );

const writeDrafts = async (
  trx: Transaction<DB>,
  context: ChangeSetServiceContext,
  changeSetId: string,
  work: PromotionWork,
) => {
  const by = actorColumns(context.actor);
  for (const draft of work.drafts) {
    const inserted = await schemaDraftsRepository.insert(
      {
        changeSetId,
        definitionId: draft.definitionId,
        kind: draft.kind,
        apiKey: draft.apiKey,
        baseVersion: draft.baseVersion,
        definition: draft.definition,
        shared: draft.shared,
        updatedByType: by.type,
        updatedById: by.id,
      },
      trx,
    );
    if (inserted) {
      await changeSetItemsRepository.insertSchemaItem(changeSetId, inserted.id, trx);
    }
  }
};

export type CreateInput = {
  promotion: PromotionRow;
  environment: PullEnvironment;
  bundle: ParsedBundle;
  work: PromotionWork;
  /** The files the transferring step stored (the ship creates their asset rows). */
  staged: StagedMediaAsset[];
  /** PROMOTION_STAGED_MAX_BYTES: checked again here, so pulls that ran side by side cannot pass it together. */
  stagedLimit: number;
};

/** The set this pull already created (a retry after the creating step committed), if a set holds its key. */
const ownSet = (holder: ChangeSetRow, promotionId: string, digest: string) => {
  const provenance = holder.promoted_from === null ? null : readPromotedFrom(holder.promoted_from);
  if (provenance?.promotionId !== promotionId) {
    throw alreadyPulled(holder.id);
  }
  if (provenance.bundleDigest !== digest) {
    throw new AppError(
      409,
      PROMOTION_ERRORS.bundleChanged,
      'The upstream sent another bundle for this change set than before',
    );
  }
  return holder.id;
};

/** What the set keeps of the pull's media until it ships: new folders and the stored files, or nothing. */
const stagedMediaOf = (input: CreateInput): string | null =>
  input.staged.length === 0 && input.work.folders.length === 0
    ? null
    : JSON.stringify({
        folders: input.work.folders.map((folder) => ({
          id: folder.id,
          parentId: folder.parentId,
          name: folder.name,
        })),
        assets: input.staged,
      } satisfies StagedMedia);

const insertSet = async (
  trx: Transaction<DB>,
  context: ChangeSetServiceContext,
  input: CreateInput,
  key: string,
) => {
  const header = input.bundle.header.changeSet;
  const provenance = provenanceOf(input.bundle, input.environment, input.promotion.id);
  const set = await changeSetsRepository
    .insert(
      {
        site_id: context.site.id,
        title: header.title.trim() || 'Pulled change set',
        description: header.description,
        source: 'manual',
        created_by: adminIdOf(context.actor),
        created_by_token: tokenIdOf(context.actor),
        promoted_from: JSON.stringify(provenance),
        promotion_key: key,
        promotion_media: stagedMediaOf(input),
      },
      trx,
    )
    .catch((error: unknown) => {
      if (isUniqueViolation(error)) {
        throw alreadyPulled();
      }
      throw error;
    });
  return { set, provenance };
};

/**
 * Writes the set's content: schema drafts and pulled items (its media is kept on the set row, see `insertSet`). An entry that does not exist here yet
 * gets no row now: its items carry its ID (`promotion.newEntryId`) and the ship creates it.
 */
const fillSet = async (
  trx: Transaction<DB>,
  context: ChangeSetServiceContext,
  input: CreateInput,
  changeSetId: string,
) => {
  await writeDrafts(trx, context, changeSetId, input.work);
  const pulledBy = pulledByOf(context.actor);
  await changeSetItemsRepository.insertPromotionItems(
    changeSetId,
    input.work.entries.map((entry) => ({
      entryId: entry.isNew ? null : entry.entryId,
      modelId: entry.modelId,
      locale: entry.locale,
      action: entry.action,
      promotion: { ...entry.promotion, pulledBy, ...(entry.isNew ? { newEntryId: entry.entryId } : {}) },
    })),
    trx,
  );
};

/**
 * The creating step, in one transaction: the promotion key checked again (a retry that finds the set it
 * created goes on to `done`; another holder is `PROMOTION_ALREADY_PULLED`), then the set and everything it
 * holds, its audit and timeline rows, the `change_set.pulled` event, and the pull marked done.
 * Returns the arrived set's ID, or undefined when the pull is no longer `creating` (canceled meanwhile).
 */
export const createArrivedSet = async (
  context: ChangeSetServiceContext,
  input: CreateInput,
): Promise<string | undefined> => {
  const key = promotionKeyOf({
    url: input.environment.url,
    siteKey: input.environment.upstreamSiteKey,
    changeSetId: input.promotion.upstream_change_set_id,
  });
  return context.db.transaction().execute(async (trx) => {
    const row = await promotionsRepository.lockById(input.promotion.id, trx);
    if (!row || row.status !== 'creating') {
      return undefined;
    }
    const now = new Date();
    const holder = await changeSetsRepository.findByPromotionKey(context.site.id, key, trx);
    let changeSetId = holder ? ownSet(holder, row.id, input.bundle.digest) : undefined;
    if (!changeSetId) {
      // One set created per workspace at a time, so the total below counts every other pull's files.
      await promotionPullRepository.lockStagedMediaOnSite(context.site.id, trx);
      await assertStagedRoom(trx, {
        siteId: context.site.id,
        adding: input.staged.reduce((total, asset) => total + asset.sizeBytes, 0),
        limit: input.stagedLimit,
      });
      const { set, provenance } = await insertSet(trx, context, input, key);
      changeSetId = set.id;
      await fillSet(trx, context, input, set.id);
      await auditChangeSet(trx, context, set.id, 'change_set.create', { title: set.title });
      await auditChangeSet(trx, context, set.id, 'promotion.pulled', {
        promotionId: row.id,
        environmentName: input.environment.name,
        upstream: provenance.via.at(-1) ?? provenance.origin,
        origin: provenance.origin,
        bundleDigest: input.bundle.digest,
      });
      await writeOutboxEvent(trx, {
        type: CHANGE_SET_EVENTS.pulled,
        aggregateType: 'change_set',
        aggregateId: set.id,
        payload: {
          changeSetId: set.id,
          title: set.title,
          promotionId: row.id,
          environmentName: input.environment.name,
          upstreamChangeSetId: row.upstream_change_set_id,
        },
        siteId: context.site.id,
      });
    }
    await promotionsRepository.update(
      row.id,
      { status: 'done', change_set_id: changeSetId, finished_at: now, error: null },
      now,
      trx,
    );
    return changeSetId;
  });
};
