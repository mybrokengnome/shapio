import {
  ACTIVE_PROMOTION_STATUSES,
  PROMOTION_ERRORS,
  PROMOTION_MAX_PULL_AGE_MS,
  PROMOTION_RUN_DEADLINE_MS,
  type PromotionStatus,
} from '../../constants/promotion.js';
import { createContentPorts } from '../../content/ports.js';
import { plainErrorText, upstreamRetryAfter } from '../../content/promotion/client.js';
import { readPromotionOverwrites } from '../../content/promotion/format.js';
import { promotionKeyOf } from '../../content/promotion/hash.js';
import { stageMedia } from '../../content/promotion/media.js';
import type { ParsedBundle } from '../../content/promotion/parse.js';
import { planPromotion, type PromotionPlanView, type PromotionWork } from '../../content/promotion/plan.js';
import { summarizePlan } from '../../content/promotion/planSummary.js';
import {
  createArrivedSet,
  downloadBundle,
  removeUnclaimedMedia,
  type PullEnvironment,
} from '../../content/promotion/pull.js';
import { assertStagedRoom } from '../../content/promotion/stagedMedia.js';
import { AppError } from '../../helpers/appError.js';
import { PermanentJobError, RescheduleJobError, type JobContext, type JobHandler } from '../../jobs/types.js';
import type { MediaStorage } from '../../media/types.js';
import * as environmentsRepository from '../../repositories/environments.js';
import * as promotionsRepository from '../../repositories/promotions.js';
import type { PromotionRow } from '../../repositories/promotions.js';
import type { SiteRef } from '../../services/actorContext.js';
import type { ChangeSetServiceContext } from '../../services/changeSets.js';
import { upstreamConnectionOf } from '../../services/environments.js';
import { jobContentContext, type PublishingJobEnvironment } from '../jobEnvironment.js';
import { loadActor } from '../principals.js';

/**
 * `changeSet.pull` (plan promotion §7): one pull of an upstream change set, its payload the promotion ID only
 * (the token is read from the environment row). The steps run in order on the `promotions` row, each recorded
 * there: `fetching` (version check, the bundle), `planning` (conflicts or refused rights end the pull as
 * `refused`, with the plan), `transferring` (media files this workspace lacks), `creating` (one transaction).
 * A retried run starts again from `fetching` (the bundle of a shipped set never changes; a different one is
 * refused); the creating step finds a set it already created by its key. A failure that retrying cannot fix
 * ends the pull as `failed` and deletes the media files it wrote that no asset row claims.
 */
export type PullJobDependencies = {
  storage: MediaStorage;
  maxUploadBytes: number;
  /** MEDIA_ALLOWED_TYPES: a pulled file must be one of these, by its bytes, as an upload must. */
  allowedTypes: readonly string[];
};

type PullPayload = { promotionId?: unknown };

/** The pull was canceled (or ended) while this run worked: stop without touching it. */
class PullEnded extends Error {
  constructor(readonly status: string) {
    super(`The pull is ${status}`);
    this.name = 'PullEnded';
  }
}

const isActive = (status: string) => (ACTIVE_PROMOTION_STATUSES as readonly string[]).includes(status);

type Run = {
  environment: PublishingJobEnvironment;
  deps: PullJobDependencies;
  row: PromotionRow;
  job: JobContext;
  /** Aborted when the job stops, the run passes its deadline, or the pull is canceled: in-flight requests end. */
  signal: AbortSignal;
};

/** Moves the pull to its next step, unless it ended meanwhile (canceled). */
const advance = async (
  run: Run,
  status: PromotionStatus,
  changes: Parameters<typeof promotionsRepository.update>[1] = {},
) =>
  run.environment.runtime.db.transaction().execute(async (trx) => {
    const row = await promotionsRepository.lockById(run.row.id, trx);
    if (!row || !isActive(row.status)) {
      throw new PullEnded(row?.status ?? 'missing');
    }
    return (await promotionsRepository.update(
      run.row.id,
      { ...changes, status },
      new Date(),
      trx,
    )) as PromotionRow;
  });

const finish = (
  run: Run,
  status: 'refused' | 'failed' | 'done',
  changes: Parameters<typeof promotionsRepository.update>[1],
) =>
  run.environment.runtime.db.transaction().execute(async (trx) => {
    const row = await promotionsRepository.lockById(run.row.id, trx);
    if (!row || !isActive(row.status)) {
      return;
    }
    const now = new Date();
    await promotionsRepository.update(run.row.id, { ...changes, status, finished_at: now }, now, trx);
  });

const environmentOf = async (run: Run) => {
  const row = run.row.environment_id
    ? await environmentsRepository.findById(run.row.environment_id, run.environment.runtime.db)
    : undefined;
  if (!row || row.site_id !== run.row.site_id) {
    throw new AppError(409, 'ENVIRONMENT_NOT_FOUND', 'The environment of this pull was deleted');
  }
  if (!row.enabled) {
    throw new AppError(
      409,
      PROMOTION_ERRORS.environmentDisabled,
      `The environment "${row.name}" is turned off`,
    );
  }
  return row;
};

const contextOf = async (run: Run): Promise<ChangeSetServiceContext> => {
  const actor = await loadActor(
    run.environment.runtime.db,
    { adminUserId: run.row.requested_by, tokenId: run.row.requested_by_token },
    `promotion:${run.row.id}`,
    run.row.site_id,
  );
  return {
    ...(await jobContentContext(run.environment, actor, run.row.site_id)),
    ports: createContentPorts(run.environment.runtime.db),
  };
};

/** The digest a previous run of this pull planned with, if any. */
const plannedDigest = (row: PromotionRow): string | undefined =>
  typeof (row.plan as { bundleDigest?: unknown } | null)?.bundleDigest === 'string'
    ? (row.plan as { bundleDigest: string }).bundleDigest
    : undefined;

const fetchStep = async (
  run: Run,
  site: SiteRef,
  environment: PullEnvironment & { row: Awaited<ReturnType<typeof environmentOf>> },
) => {
  await advance(run, 'fetching');
  const connection = upstreamConnectionOf(run.environment.runtime, site, environment.row, run.signal);
  const bundle = await downloadBundle(connection, run.row.upstream_change_set_id);
  const earlier = plannedDigest(run.row);
  if (earlier !== undefined && earlier !== bundle.digest) {
    throw new AppError(
      409,
      PROMOTION_ERRORS.bundleChanged,
      'The upstream sent another bundle for this change set than before',
    );
  }
  return { connection, bundle };
};

/** Deletes the files this pull wrote that `kept` does not hold and no asset row claims, then forgets them. */
const removeLeftovers = async (run: Run, kept: ReadonlySet<string>) => {
  const { db } = run.environment.runtime;
  const row = await promotionsRepository.findById(run.row.id, db);
  const keys = Array.isArray(row?.media_written) ? (row.media_written as string[]) : [];
  const leftover = keys.filter((key) => !kept.has(key));
  if (leftover.length > 0) {
    await removeUnclaimedMedia(db, run.deps.storage, leftover, run.job.log);
  }
  if (keys.length > 0) {
    await promotionsRepository.update(run.row.id, { media_written: [] }, new Date(), db);
  }
};

const runSteps = async (run: Run) => {
  const row = await environmentOf(run);
  const environment = { name: row.name, url: row.url, upstreamSiteKey: row.upstream_site_key, row };
  const context = await contextOf(run);
  const { connection, bundle } = await fetchStep(run, context.site, environment);
  await advance(run, 'planning', { upstream_title: bundle.header.changeSet.title.slice(0, 500) });
  const plan = await planPromotion(context, {
    bundle,
    overwrite: readPromotionOverwrites(run.row.overwrite),
    maxUploadBytes: run.deps.maxUploadBytes,
    allowedTypes: run.deps.allowedTypes,
    pinKey: run.environment.runtime.promotionPinKey,
    promotionKey: promotionKeyOf({
      url: row.url,
      siteKey: row.upstream_site_key,
      changeSetId: run.row.upstream_change_set_id,
    }),
  });
  if (!plan.view.ok) {
    await finish(run, 'refused', {
      plan: summarizePlan(plan.view),
      error: { code: PROMOTION_ERRORS.refused, message: refusalMessage(plan.view) },
    });
    return { status: 'refused' as const };
  }
  if (nothingToChange(plan.work)) {
    // Every item is `unchanged` here (an unpublish of an entry that does not exist here): no set is created, so
    // nothing holds the upstream set's key and a later pull of it is not blocked.
    await finish(run, 'done', { plan: summarizePlan(plan.view), change_set_id: null, error: null });
    return { status: 'done' as const, changeSetId: undefined };
  }
  let current = await advance(run, 'transferring', { plan: summarizePlan(plan.view) });
  const stagedLimit = run.environment.runtime.config.promotionStagedMaxBytes;
  await assertStagedRoom(context.db, {
    siteId: run.row.site_id,
    adding: plan.work.assets.reduce((total, asset) => total + asset.sizeBytes, 0),
    limit: stagedLimit,
  });
  const staged = await stageMedia(
    {
      target: {
        db: context.db,
        storage: run.deps.storage,
        siteId: run.row.site_id,
        maxUploadBytes: run.deps.maxUploadBytes,
        allowedTypes: run.deps.allowedTypes,
      },
      connection,
      upstreamChangeSetId: run.row.upstream_change_set_id,
      record: async (key: string) => {
        const written = [...new Set([...(current.media_written as string[]), key])];
        current = await advance(run, 'transferring', { media_written: written });
      },
    },
    plan.work.assets,
  );
  current = await advance(run, 'creating');
  const changeSetId = await createArrivedSet(context, {
    promotion: current,
    environment,
    bundle: bundle satisfies ParsedBundle,
    work: plan.work,
    staged,
    stagedLimit,
  });
  if (changeSetId) {
    // Files of earlier attempts of this pull that the set does not keep (a retry downloads under new keys).
    await removeLeftovers(run, new Set(staged.map((asset) => asset.storageKey)));
  }
  return { status: changeSetId ? ('done' as const) : ('ended' as const), changeSetId };
};

/** Why the pull was refused, saying what to do (the plan's per-item reasons are the dry run's to show). */
const refusalMessage = (view: PromotionPlanView): string =>
  [...view.entries, ...view.definitions].some((item) => item.reason === 'staleOverwrite')
    ? 'An overwrite choice is out of date (the content changed here since the dry run, or the server signing ' +
      'secret changed); nothing was pulled. Run the dry run again and choose again.'
    : 'The pull found conflicts or rights it lacks; nothing was pulled. Run the dry run to see each one: ' +
      'choose overwrite for content changed here, or fix the rest on the upstream and pull again.';

/** The plan writes nothing here: no schema draft, entry item, media file or folder. */
const nothingToChange = (work: PromotionWork) =>
  work.drafts.length === 0 &&
  work.entries.length === 0 &&
  work.assets.length === 0 &&
  work.folders.length === 0;

/** Errors no retry fixes: anything the request, the bundle or the upstream's answer decided. */
const isFinal = (error: unknown, job: JobContext) => {
  if (error instanceof PermanentJobError || job.attempt >= job.maxAttempts) {
    return true;
  }
  if (!(error instanceof AppError)) {
    return false;
  }
  const upstreamStatus = (error.details as { status?: unknown } | undefined)?.status;
  return error.statusCode < 500 || (typeof upstreamStatus === 'number' && upstreamStatus < 500);
};

const errorOf = (error: unknown) =>
  error instanceof AppError
    ? {
        code: error.code,
        message: plainErrorText(error.message),
        ...(error.details !== undefined ? { details: error.details } : {}),
      }
    : {
        code: 'PROMOTION_FAILED',
        message: plainErrorText(error instanceof Error ? error.message : String(error)),
      };

const cleanUp = (run: Run) => removeLeftovers(run, new Set());

/** The pull has run longer than a pull may live: an upstream that keeps answering 429 is not waited for. */
const tooOld = (row: PromotionRow, now = Date.now()) =>
  now - row.created_at.getTime() > PROMOTION_MAX_PULL_AGE_MS;

const timedOut = () =>
  new AppError(
    408,
    PROMOTION_ERRORS.timedOut,
    'The pull took too long and was stopped; nothing of it was created. Try again later.',
  );

const CANCEL_POLL_MS = 1000;

/**
 * The run's signal: the job's, the run deadline, and a cancel of the pull (polled on the row), so a canceled or
 * stuck pull stops its in-flight requests at once. `stop` ends the polling.
 */
const runSignal = (environment: PublishingJobEnvironment, row: PromotionRow, job: JobContext) => {
  const canceled = new AbortController();
  const poll = setInterval(() => {
    promotionsRepository
      .findById(row.id, environment.runtime.db)
      .then((current) => {
        if (!current || !isActive(current.status)) {
          canceled.abort(new PullEnded(current?.status ?? 'missing'));
        }
      })
      .catch((error: unknown) =>
        job.log.warn({ err: error, promotionId: row.id }, 'could not check the pull'),
      );
  }, CANCEL_POLL_MS);
  poll.unref();
  const deadline = AbortSignal.timeout(PROMOTION_RUN_DEADLINE_MS);
  return {
    signal: AbortSignal.any([job.signal, deadline, canceled.signal]),
    deadline,
    stop: () => clearInterval(poll),
  };
};

export const createChangeSetPullHandler =
  (environment: PublishingJobEnvironment, deps: PullJobDependencies): JobHandler =>
  async (job) => {
    const { promotionId } = (job.payload ?? {}) as PullPayload;
    const row =
      typeof promotionId === 'string'
        ? await promotionsRepository.findById(promotionId, environment.runtime.db)
        : undefined;
    if (!row || !isActive(row.status)) {
      return { skipped: row?.status ?? 'missing' };
    }
    const watch = runSignal(environment, row, job);
    const run: Run = { environment, deps, row, job, signal: watch.signal };
    try {
      if (tooOld(row)) {
        throw timedOut();
      }
      return { promotionId: row.id, ...(await runSteps(run)) };
    } catch (caught) {
      const reason: unknown = watch.signal.aborted ? watch.signal.reason : undefined;
      if (caught instanceof PullEnded || reason instanceof PullEnded) {
        await cleanUp(run);
        return {
          promotionId: row.id,
          skipped: (caught instanceof PullEnded ? caught : (reason as PullEnded)).status,
        };
      }
      const failure = watch.deadline.aborted ? timedOut() : caught;
      const retryAfter = upstreamRetryAfter(failure);
      if (retryAfter !== undefined && !tooOld(row, Date.now() + retryAfter * 1000)) {
        // The upstream's rate limit: come back when it says, without spending an attempt.
        throw new RescheduleJobError(
          'The upstream is rate limiting',
          new Date(Date.now() + retryAfter * 1000),
          {
            cause: failure,
          },
        );
      }
      // An upstream still rate limiting when the pull would outlive PROMOTION_MAX_PULL_AGE_MS: the pull ends.
      const error = retryAfter === undefined ? failure : timedOut();
      if (retryAfter === undefined && !isFinal(error, job)) {
        throw error;
      }
      await finish(run, 'failed', { error: errorOf(error) });
      await cleanUp(run);
      job.log.warn({ promotionId: row.id, error: errorOf(error) }, 'pull failed; nothing of it was created');
      return { promotionId: row.id, status: 'failed' };
    } finally {
      watch.stop();
    }
  };
