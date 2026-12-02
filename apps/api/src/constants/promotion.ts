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

/** A bundle as a whole, and one of its lines. */
export const PROMOTION_MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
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
} as const;
