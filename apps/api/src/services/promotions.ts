import type { FastifyBaseLogger } from 'fastify';
import {
  CANCELABLE_PROMOTION_STATUSES,
  PROMOTION_DRY_RUN_MAX_CONCURRENT,
  PROMOTION_DRY_RUN_RETRY_AFTER_SECONDS,
  type PromotionStatus,
} from '../constants/promotion.js';
import { PUBLISHING_JOBS } from '../constants/publishing.js';
import { readPromotionOverwrites, type PromotionOverwrite } from '../content/promotion/format.js';
import { promotionKeyOf } from '../content/promotion/hash.js';
import { planPromotion, type PromotionPlanView } from '../content/promotion/plan.js';
import {
  summarizePlan,
  summaryForReader,
  type PromotionPlanSummary,
} from '../content/promotion/planSummary.js';
import { alreadyPulled, downloadBundle, removeUnclaimedMedia } from '../content/promotion/pull.js';
import { AppError } from '../helpers/appError.js';
import { enqueueJob } from '../jobs/queue.js';
import type { MediaStorage } from '../media/types.js';
import { adminIdOf, tokenIdOf } from '../publishing/principals.js';
import type { PublishingRuntime } from '../publishing/runtime.js';
import * as changeSetsRepository from '../repositories/changeSets.js';
import * as promotionsRepository from '../repositories/promotions.js';
import type { PromotionRow } from '../repositories/promotions.js';
import { recordAudit } from './audit.js';
import type { ChangeSetServiceContext } from './changeSets.js';
import { auditFields } from './changeSets.js';
import { createFullReadOf, type FullReadOf } from './entryReadAccess.js';
import { connectionFor, upstreamConnectionOf } from './environments.js';

/**
 * Pulling a change set from an environment (plan promotion §4.2 dry run, §4.3): the dry run fetches the
 * bundle inline and returns the plan, writing nothing; a pull writes the `promotions` row and queues the
 * `changeSet.pull` job (its payload is the row's ID only). Routes need `changes.manage`; the rights the set
 * needs (§2) are checked by the plan, with the puller's own grants, in the dry run and again in the job.
 */
export type PromotionServiceContext = ChangeSetServiceContext & {
  runtime: PublishingRuntime;
  storage: MediaStorage;
  maxUploadBytes: number;
  allowedTypes: readonly string[];
  log: Pick<FastifyBaseLogger, 'warn' | 'error'>;
};

const PULL_MAX_ATTEMPTS = 5;
const LIST_LIMIT = 50;

export type PromotionView = {
  id: string;
  environmentId: string | null;
  environmentName: string;
  upstreamChangeSetId: string;
  upstreamTitle: string;
  status: PromotionStatus;
  overwrite: PromotionOverwrite[];
  /** What the pull kept of its plan (set from `planning` on; kept when it was refused): no content. */
  plan: PromotionPlanSummary | null;
  error: { code: string; message: string; details?: unknown } | null;
  /** The arrived set, once the pull is done (null for a pull that had nothing to change here). */
  changeSetId: string | null;
  /** The pull is done and created no set: every item was already as the upstream set leaves it here. */
  nothingToChange: boolean;
  requestedBy: string | null;
  requestedByToken: string | null;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
};

/** The stored plan summary (a row written before summaries existed held the whole plan: summarized here). */
const storedPlanOf = (plan: unknown): PromotionPlanSummary | null => {
  if (plan === null || typeof plan !== 'object') {
    return null;
  }
  return 'upstream' in plan ? summarizePlan(plan as PromotionPlanView) : (plan as PromotionPlanSummary);
};

/** A pull as `context`'s caller sees it: its stored plan passes through the caller's read rights. */
const viewFor = async (
  context: PromotionServiceContext,
  row: PromotionRow,
  fullReadOf: FullReadOf = createFullReadOf(context),
): Promise<PromotionView> => {
  const view = toPromotionView(row);
  return view.plan === null ? view : { ...view, plan: await summaryForReader(view.plan, fullReadOf) };
};

const toPromotionView = (row: PromotionRow): PromotionView => ({
  id: row.id,
  environmentId: row.environment_id,
  environmentName: row.environment_name,
  upstreamChangeSetId: row.upstream_change_set_id,
  upstreamTitle: row.upstream_title,
  status: row.status as PromotionStatus,
  overwrite: readPromotionOverwrites(row.overwrite),
  plan: storedPlanOf(row.plan),
  error: (row.error as PromotionView['error']) ?? null,
  changeSetId: row.change_set_id,
  nothingToChange: row.status === 'done' && row.change_set_id === null,
  requestedBy: row.requested_by,
  requestedByToken: row.requested_by_token,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  finishedAt: row.finished_at,
});

const notFound = (id: string) => new AppError(404, 'PROMOTION_NOT_FOUND', `No pull ${id}`, { id });

export type PullInput = {
  environmentId: string;
  changeSetId: string;
  overwrite?: PromotionOverwrite[] | undefined;
};

/**
 * Dry runs in progress in this process, by workspace and caller: one at a time each (a dry run holds a bundle in
 * memory), and PROMOTION_DRY_RUN_MAX_CONCURRENT in all (security review L-C). Keyed by caller, so one person's
 * slow or hostile upstream never blocks anyone else's dry run (security review N4) until the process-wide limit.
 * Per process on purpose: the limits bound this process's memory, which another process does not share.
 */
const dryRunsInProgress = new Set<string>();

const dryRunBusy = () =>
  new AppError(
    429,
    'PROMOTION_DRY_RUN_BUSY',
    'Another dry run of yours is in progress in this workspace; try again when it is done',
  );

const dryRunsFull = () =>
  new AppError(
    429,
    'PROMOTION_DRY_RUN_BUSY',
    `Too many dry runs are in progress on this server; try again in ${PROMOTION_DRY_RUN_RETRY_AFTER_SECONDS} seconds`,
    { retryAfter: PROMOTION_DRY_RUN_RETRY_AFTER_SECONDS },
  );

const dryRunTimedOut = (timeoutMs: number) =>
  new AppError(
    504,
    'PROMOTION_DRY_RUN_TIMEOUT',
    `The dry run took longer than ${Math.round(timeoutMs / 1000)} seconds (PROMOTION_DRY_RUN_TIMEOUT_MS) and was stopped`,
  );

const callerKeyOf = (context: PromotionServiceContext) => {
  const admin = adminIdOf(context.actor);
  const token = tokenIdOf(context.actor);
  return `${context.site.id}:${admin ? `admin:${admin}` : `token:${token ?? 'none'}`}`;
};

/**
 * `POST /environments/:id/dry-run`: the plan of pulling one upstream set, fetched now. Writes nothing. One dry
 * run per caller and workspace at a time and PROMOTION_DRY_RUN_MAX_CONCURRENT in all (per process), stopped
 * after PROMOTION_DRY_RUN_TIMEOUT_MS.
 */
export const dryRun = async (
  context: PromotionServiceContext,
  environmentId: string,
  input: { changeSetId: string; overwrite?: PromotionOverwrite[] | undefined },
): Promise<DryRunView> => {
  const key = callerKeyOf(context);
  if (dryRunsInProgress.has(key)) {
    throw dryRunBusy();
  }
  if (dryRunsInProgress.size >= PROMOTION_DRY_RUN_MAX_CONCURRENT) {
    throw dryRunsFull();
  }
  dryRunsInProgress.add(key);
  const timeoutMs = context.runtime.config.promotionDryRunTimeoutMs;
  const deadline = AbortSignal.timeout(timeoutMs);
  const work = planDryRun(context, environmentId, input, deadline);
  // The caller's slot is free once the work itself has ended (after a timeout too), never before.
  void work.then(
    () => dryRunsInProgress.delete(key),
    () => dryRunsInProgress.delete(key),
  );
  try {
    return await withDeadline(work, deadline, () => dryRunTimedOut(timeoutMs));
  } catch (caught) {
    const error = deadline.aborted ? dryRunTimedOut(timeoutMs) : caught;
    // Upstream, bundle, plan and permission failures are AppErrors with their own status; anything else is a
    // fault here (a 500): logged with what the dry run was for, without the bundle's content.
    if (!(error instanceof AppError)) {
      context.log.error(
        { err: error, siteId: context.site.id, environmentId, upstreamChangeSetId: input.changeSetId },
        'dry run failed unexpectedly',
      );
    }
    throw error;
  }
};

/**
 * `work`, or `timedOut()` once `deadline` fires, whichever comes first. The upstream requests stop with the
 * signal; planning between requests is not interruptible, so the answer does not wait for it.
 */
const withDeadline = <T>(work: Promise<T>, deadline: AbortSignal, timedOut: () => Error): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(timedOut());
    if (deadline.aborted) {
      onAbort();
      return;
    }
    deadline.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => deadline.removeEventListener('abort', onAbort));
  });

/** The dry run's answer: the plan, and the set of this workspace already holding the upstream set, if any. */
export type DryRunView = PromotionPlanView & {
  alreadyPulled: { changeSetId: string; status: string } | null;
};

const planDryRun = async (
  context: PromotionServiceContext,
  environmentId: string,
  input: { changeSetId: string; overwrite?: PromotionOverwrite[] | undefined },
  signal: AbortSignal,
): Promise<DryRunView> => {
  const { row } = await connectionFor(context.runtime, context.site, environmentId);
  const connection = upstreamConnectionOf(context.runtime, context.site, row, signal);
  const bundle = await downloadBundle(connection, input.changeSetId);
  const promotionKey = promotionKeyOf({
    url: row.url,
    siteKey: row.upstream_site_key,
    changeSetId: input.changeSetId,
  });
  const plan = await planPromotion(context, {
    bundle,
    overwrite: input.overwrite ?? [],
    maxUploadBytes: context.maxUploadBytes,
    allowedTypes: context.allowedTypes,
    pinKey: context.runtime.promotionPinKey,
    promotionKey,
  });
  // The same check the pull makes first (a set of this workspace, which every caller of the route may read).
  const holder = await changeSetsRepository.findByPromotionKey(context.site.id, promotionKey, context.db);
  if (!holder) {
    return { ...plan.view, alreadyPulled: null };
  }
  return alreadyPulledView(plan.view, { changeSetId: holder.id, status: holder.status });
};

/**
 * The dry run of a set this workspace already holds: nothing to pull, so nothing to resolve. The items are left
 * out (compared now, a shipped set's own changes would read as conflicts), and `ok` is false like the pull's
 * refusal; the upstream set and the target stay, so the answer still says what was asked about.
 */
const alreadyPulledView = (
  view: PromotionPlanView,
  alreadyPulled: NonNullable<DryRunView['alreadyPulled']>,
): DryRunView => ({
  ...view,
  definitions: [],
  entries: [],
  media: { files: [], folders: 0, conflicts: [] },
  permissions: { refused: [] },
  acknowledgements: { breaking: false, destructive: false },
  conflicts: 0,
  ok: false,
  alreadyPulled,
});

/** `POST /promotions`: refuses an upstream set this workspace already holds, else queues the pull. */
export const startPull = async (
  context: PromotionServiceContext,
  input: PullInput,
): Promise<PromotionView> => {
  const { row: environment } = await connectionFor(context.runtime, context.site, input.environmentId);
  const key = promotionKeyOf({
    url: environment.url,
    siteKey: environment.upstream_site_key,
    changeSetId: input.changeSetId,
  });
  const row = await context.db.transaction().execute(async (trx) => {
    const holder = await changeSetsRepository.findByPromotionKey(context.site.id, key, trx);
    if (holder) {
      throw alreadyPulled(holder.id);
    }
    const inserted = await promotionsRepository.insert(
      {
        site_id: context.site.id,
        environment_id: environment.id,
        environment_name: environment.name,
        upstream_change_set_id: input.changeSetId,
        upstream_title: '',
        overwrite: input.overwrite ?? [],
        requested_by: adminIdOf(context.actor),
        requested_by_token: tokenIdOf(context.actor),
      },
      trx,
    );
    const { job } = await enqueueJob(
      {
        type: PUBLISHING_JOBS.changeSetPull,
        payload: { promotionId: inserted.id },
        idempotencyKey: `${PUBLISHING_JOBS.changeSetPull}:${inserted.id}`,
        maxAttempts: PULL_MAX_ATTEMPTS,
      },
      trx,
    );
    await recordAudit(trx, {
      ...auditFields(context),
      action: 'promotion.request',
      target: { type: 'promotion', id: inserted.id },
      metadata: {
        environmentId: environment.id,
        environmentName: environment.name,
        upstreamChangeSetId: input.changeSetId,
        overwrite: (input.overwrite ?? []).length,
      },
    });
    return promotionsRepository.update(inserted.id, { job_id: job.id }, new Date(), trx);
  });
  return viewFor(context, row as PromotionRow);
};

export const listPromotions = async (
  context: PromotionServiceContext,
  query: { changeSetId?: string | undefined; environmentId?: string | undefined },
) => {
  const rows = await promotionsRepository.listOnSite(
    context.site.id,
    {
      ...(query.changeSetId ? { changeSetId: query.changeSetId } : {}),
      ...(query.environmentId ? { environmentId: query.environmentId } : {}),
      limit: LIST_LIMIT,
    },
    context.db,
  );
  const fullReadOf = createFullReadOf(context);
  return Promise.all(rows.map((row) => viewFor(context, row, fullReadOf)));
};

export const getPromotion = async (context: PromotionServiceContext, id: string) => {
  const row = await promotionsRepository.findOnSite(context.site.id, id, context.db);
  if (!row) {
    throw notFound(id);
  }
  return viewFor(context, row);
};

/** Cancels a pull before its creating step; the media files it wrote that no asset claims are deleted. */
export const cancelPromotion = async (context: PromotionServiceContext, id: string) => {
  const row = await context.db.transaction().execute(async (trx) => {
    const locked = await promotionsRepository.lockById(id, trx);
    if (!locked || locked.site_id !== context.site.id) {
      throw notFound(id);
    }
    if (!(CANCELABLE_PROMOTION_STATUSES as readonly string[]).includes(locked.status)) {
      throw new AppError(
        409,
        'PROMOTION_NOT_CANCELABLE',
        `A pull that is ${locked.status} cannot be canceled`,
        {
          status: locked.status,
        },
      );
    }
    const now = new Date();
    await recordAudit(trx, {
      ...auditFields(context),
      action: 'promotion.cancel',
      target: { type: 'promotion', id },
      metadata: { upstreamChangeSetId: locked.upstream_change_set_id },
    });
    return promotionsRepository.update(id, { status: 'canceled', finished_at: now }, now, trx);
  });
  const keys = Array.isArray(row?.media_written) ? (row.media_written as string[]) : [];
  if (keys.length > 0) {
    await removeUnclaimedMedia(context.db, context.storage, keys, context.log);
  }
  return viewFor(context, row as PromotionRow);
};
