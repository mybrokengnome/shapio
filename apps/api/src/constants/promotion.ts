import { RESTORE_MAX_ITEMS } from './publishing.js';
import { MAX_CONTENT_DEPTH } from './requestBody.js';

/**
 * Pulling a change set from another instance (plan promotion, ADR 0016). The job name and the webhook event
 * live with the other publishing ones (`PUBLISHING_JOBS.changeSetPull`, `CHANGE_SET_EVENTS.pulled`).
 */

/** The permission the upstream's export endpoints need (a workspace action no role gets by default). */
export const EXPORT_ACTION = 'changes.export';

/** A pull's states (`promotions.status`, its check constraint). */
export const PROMOTION_STATUSES = [
  'queued',
  'fetching',
  'planning',
  'transferring',
  'creating',
  'done',
  'refused',
  'failed',
  'canceled',
] as const;
export type PromotionStatus = (typeof PROMOTION_STATUSES)[number];

/** States a pull is still running in (an environment cannot be deleted while one of its pulls is). */
export const ACTIVE_PROMOTION_STATUSES = [
  'queued',
  'fetching',
  'planning',
  'transferring',
  'creating',
] as const satisfies readonly PromotionStatus[];

/** States a pull can be canceled in (before anything is created). */
export const CANCELABLE_PROMOTION_STATUSES = [
  'queued',
  'fetching',
  'planning',
  'transferring',
] as const satisfies readonly PromotionStatus[];

/**
 * A bundle as a whole, and one of its lines. The whole-bundle cap is the ceiling: an upstream never writes more,
 * and a pulling instance reads at most PROMOTION_MAX_BUNDLE_BYTES (default below, at most this), because the plan
 * holds the parsed bundle in memory (about five times its size; security review M4).
 */
export const PROMOTION_MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
export const PROMOTION_DEFAULT_PULL_BUNDLE_BYTES = 32 * 1024 * 1024;
export const PROMOTION_MAX_LINE_BYTES = 16 * 1024 * 1024;
/**
 * The deepest one bundle record may nest: an entry record holds content (at most `MAX_CONTENT_DEPTH`) under the
 * record, its `locales` list, and a locale item: 3 levels more, plus 1 to spare.
 */
export const PROMOTION_MAX_RECORD_DEPTH = MAX_CONTENT_DEPTH + 4;
/** Entry items in one pulled set: a set ships in one transaction, like a restore. */
export const PROMOTION_MAX_ENTRY_ITEMS = RESTORE_MAX_ITEMS;
export const PROMOTION_MAX_DEFINITIONS = 500;
export const PROMOTION_MAX_MEDIA_FILES = 500;
/** The whole of one bundle or media file download (a drip-fed answer ends here). */
export const PROMOTION_TRANSFER_DEADLINE_MS = 10 * 60 * 1000;
/** One run of a pull job, all steps: past it the run is aborted and the pull fails. */
export const PROMOTION_RUN_DEADLINE_MS = 30 * 60 * 1000;
/**
 * A pull's whole life, from the request: an upstream that keeps answering 429 is not waited for past it (the
 * pull fails instead of being rescheduled again).
 */
export const PROMOTION_MAX_PULL_AGE_MS = 2 * 60 * 60 * 1000;
/**
 * The window of PROMOTION_RATE_LIMIT_MAX: requests that make this instance call an upstream (test, incoming,
 * dry run, pull), per admin or admin API token. Each one opens outbound connections and a dry run reads a
 * whole bundle into memory (security review M4).
 */
export const PROMOTION_OUTBOUND_RATE_WINDOW_MS = 60 * 1000;
/**
 * Dry runs this process runs at once, across every caller and workspace (security review L-C): each holds a
 * bundle in memory, and the per-caller limit alone lets someone who can create tokens run one per token. A
 * dry run past it is `429 PROMOTION_DRY_RUN_BUSY`, to retry after PROMOTION_DRY_RUN_RETRY_AFTER_SECONDS.
 */
export const PROMOTION_DRY_RUN_MAX_CONCURRENT = 4;
export const PROMOTION_DRY_RUN_RETRY_AFTER_SECONDS = 5;
/** Environment and pull routes that change something here (create, update, delete, cancel), per client address. */
export const PROMOTION_ROUTE_RATE_LIMIT = { max: 60, timeWindow: 60 * 1000 } as const;
/** Upstream error text kept on a pull (plain text, cut at this many characters). */
export const PROMOTION_ERROR_TEXT_LIMIT = 2048;
/** Page size of the upstream's shipped-set list. */
export const PROMOTION_INCOMING_PAGE_LIMIT = 100;
/** How old a failed or canceled pull's leftover media files must be before the sweep deletes them. */
export const PROMOTION_MEDIA_SWEEP_AGE_MS = 60 * 60 * 1000;

/** Error codes of the feature (`AppError` codes; the messages say "workspace", never "site"). */
export const PROMOTION_ERRORS = {
  /** The upstream set has no snapshot, or its schema history from before 0.9.0 is missing. */
  notExportable: 'PROMOTION_NOT_EXPORTABLE',
  /** Upstream and this instance run different major.minor versions. */
  versionMismatch: 'PROMOTION_VERSION_MISMATCH',
  /** The environment is this instance's own workspace. */
  environmentIsSelf: 'ENVIRONMENT_IS_SELF',
  /** The environment is another workspace of this instance. */
  sameInstance: 'ENVIRONMENT_SAME_INSTANCE',
  /** Plain http to an address that is not an allowed private one. */
  insecureUrl: 'ENVIRONMENT_INSECURE_URL',
  /** An open or shipped set here already holds the upstream set's promotion key. */
  alreadyPulled: 'PROMOTION_ALREADY_PULLED',
  /** At ship: the target's state is not the one the pull expected. */
  targetMoved: 'PROMOTION_TARGET_MOVED',
  /** Over a bundle, line, depth, record or media cap. */
  tooLarge: 'PROMOTION_TOO_LARGE',
  /** A bundle line that is not a valid record. */
  bundleInvalid: 'PROMOTION_BUNDLE_INVALID',
  /** The pull found conflicts the request did not choose to overwrite. */
  refused: 'PROMOTION_REFUSED',
  /** The upstream answered with an error or something that is not what the export endpoints send. */
  upstreamFailed: 'PROMOTION_UPSTREAM_FAILED',
  /** A retried pull downloaded a bundle other than the one it planned (bundles of a shipped set never change). */
  bundleChanged: 'PROMOTION_BUNDLE_CHANGED',
  /** The pull ran past its run deadline or its whole life (PROMOTION_RUN_DEADLINE_MS, PROMOTION_MAX_PULL_AGE_MS). */
  timedOut: 'PROMOTION_TIMED_OUT',
  /** The environment is turned off: nothing is fetched or pulled through it. */
  environmentDisabled: 'ENVIRONMENT_DISABLED',
  /** A pull would take the workspace's staged media past PROMOTION_STAGED_MAX_BYTES. */
  stagedLimit: 'PROMOTION_STAGED_LIMIT',
  /** The upstream is rate limiting this instance (`details.retryAfter`, seconds). */
  upstreamBusy: 'PROMOTION_UPSTREAM_BUSY',
} as const;
