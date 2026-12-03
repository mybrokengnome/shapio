import type { FastifyInstance } from 'fastify';
import { PROMOTION_OUTBOUND_RATE_WINDOW_MS } from '../../../constants/promotion.js';
import { createPerActorRateLimit } from '../rateLimits.js';

/**
 * The limit on requests that make this instance call an upstream (an environment test, its incoming list, a
 * dry run, starting a pull): PROMOTION_RATE_LIMIT_MAX per minute and admin (or admin API token), on top of the
 * global per-IP one (security review M4). One counter per route group that registers it.
 */
export const createOutboundPromotionLimit = (app: FastifyInstance) =>
  createPerActorRateLimit(app, 'promotion', {
    max: app.config.publishing.promotionRateLimitMax,
    timeWindow: PROMOTION_OUTBOUND_RATE_WINDOW_MS,
  });
