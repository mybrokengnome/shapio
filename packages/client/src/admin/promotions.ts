import type { RequestFn } from '../request.js';
import { ADMIN_PATHS, withId } from './paths.js';
import type { Promotion, PromotionQuery, PullChangeSetInput } from './promotionTypes.js';
import { toQueryString } from './query.js';

const promotionPath = (id: string) => withId(ADMIN_PATHS.promotions, id);

/**
 * Pulls (plan promotion §4.3): pulling a shipped change set from an environment. The pull runs as a job; it
 * ends `done` with the arrived (open) change set, `refused` with the plan's conflicts, `failed`, or `canceled`.
 * Needs `changes.manage` plus write rights on everything the set touches.
 */
export const createPromotionsApi = (request: RequestFn) => ({
  promotions: {
    /** Starts a pull (202); 409 `PROMOTION_ALREADY_PULLED` when a set here already holds the upstream set. */
    pull: (body: PullChangeSetInput) => request<Promotion>(ADMIN_PATHS.promotions, { method: 'POST', body }),
    list: async (query: PromotionQuery = {}) =>
      (await request<{ items: Promotion[] }>(`${ADMIN_PATHS.promotions}${toQueryString(query)}`)).items,
    get: (id: string) => request<Promotion>(promotionPath(id)),
    /** Only before anything is created (queued, fetching, planning, transferring). */
    cancel: (id: string) => request<Promotion>(`${promotionPath(id)}/cancel`, { method: 'POST' }),
  },
});
