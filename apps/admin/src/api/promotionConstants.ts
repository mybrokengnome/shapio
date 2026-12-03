import {
  ACTIVE_PROMOTION_STATUSES as ACTIVE_STATUSES,
  CANCELABLE_PROMOTION_STATUSES as CANCELABLE_STATUSES,
  type PromotionStatus,
} from '@shapio/client';

/**
 * The client's pull status lists as sets, for lookups. Every other promotion value (error codes,
 * `UPSTREAM_TOKEN_ENV_PREFIX`) is imported from `@shapio/client` as it is.
 */

/** A pull still running. */
export const ACTIVE_PROMOTION_STATUSES: ReadonlySet<PromotionStatus> = new Set(ACTIVE_STATUSES);

/** A pull that can still be canceled: nothing is created yet. */
export const CANCELABLE_PROMOTION_STATUSES: ReadonlySet<PromotionStatus> = new Set(CANCELABLE_STATUSES);
