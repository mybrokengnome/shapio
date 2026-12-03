import type { Promotion, PromotionStatus } from '@shapio/client';

/**
 * Admin-side values for pulling change sets (the types come from `@shapio/client`, whose root exports types
 * only). They mirror `constants/promotion.ts` on the server.
 */

/** A pull still running (`ACTIVE_PROMOTION_STATUSES`). */
export const ACTIVE_PROMOTION_STATUSES: ReadonlySet<PromotionStatus> = new Set([
  'queued',
  'fetching',
  'planning',
  'transferring',
  'creating',
]);

/** A pull that can still be canceled (`CANCELABLE_PROMOTION_STATUSES`): nothing is created yet. */
export const CANCELABLE_PROMOTION_STATUSES: ReadonlySet<PromotionStatus> = new Set([
  'queued',
  'fetching',
  'planning',
  'transferring',
]);

/** Error codes the admin reacts to beyond showing their message (`PROMOTION_ERRORS`). */
export const PROMOTION_ERROR_CODES = {
  alreadyPulled: 'PROMOTION_ALREADY_PULLED',
  targetMoved: 'PROMOTION_TARGET_MOVED',
} as const;

/** `GET /api/admin/promotions`. */
export type PromotionList = { items: Promotion[] };
