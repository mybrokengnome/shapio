import type {
  FastifyInstance,
  FastifyRequest,
  onResponseAsyncHookHandler,
  preHandlerAsyncHookHandler,
} from 'fastify';
import { CREDENTIAL_RATE_LIMIT_PER_EMAIL, CREDENTIAL_RATE_LIMIT_PER_IP } from '../../constants/auth.js';
import { AppError } from '../../helpers/appError.js';
import { createWindowCounter, type WindowReservation } from '../../helpers/windowCounter.js';
import { normalizeEmail } from '../../services/adminUsers.js';

/**
 * Route config for credential endpoints (they authenticate by the body, not the cookie): a tight per-IP
 * limit instead of the global one, and no CSRF check (see plugins/csrf.ts).
 */
export const CREDENTIAL_ROUTE_CONFIG = { rateLimit: CREDENTIAL_RATE_LIMIT_PER_IP, csrf: false } as const;

const emailOf = (request: FastifyRequest): string => {
  const body = request.body as { email?: unknown } | undefined;
  return typeof body?.email === 'string' ? normalizeEmail(body.email) : '';
};

type PerEmailRateLimitOptions = {
  /** Which responses count against the address. Default: every response. */
  counts?: (statusCode: number) => boolean;
  /**
   * Key by (email, client IP) instead of the email alone. Logins use it: failures from one IP lock out only
   * that IP for that account, so nobody who merely knows an address can keep its owner from signing in.
   * Endpoints that send mail to the address (reset, registration, confirmation) keep the per-email key.
   */
  perClient?: boolean;
};

/**
 * A second limit keyed by the email in the body (and, for logins, the client IP), on top of the per-IP one.
 * Each request takes a slot before the handler runs (after body validation), so parallel requests can never
 * all pass the check before any is counted. A response that does not count (a successful sign-in) gives its
 * slot back afterwards, so an owner signing in on several devices is never locked out. A request whose
 * response never finishes keeps its slot. In-memory, per process (ADR 0008).
 */
export const createPerEmailRateLimit = (
  scope: string,
  { counts = () => true, perClient = false }: PerEmailRateLimitOptions = {},
): { preHandler: preHandlerAsyncHookHandler; onResponse: onResponseAsyncHookHandler } => {
  const counter = createWindowCounter(CREDENTIAL_RATE_LIMIT_PER_EMAIL);
  const reservations = new WeakMap<FastifyRequest, WindowReservation>();
  const keyOf = (request: FastifyRequest) =>
    perClient ? `${scope}:email:${emailOf(request)}:ip:${request.ip}` : `${scope}:email:${emailOf(request)}`;
  return {
    preHandler: async (request, reply) => {
      const result = counter.reserve(keyOf(request));
      if (!result.ok) {
        void reply.header('retry-after', String(result.retryAfterSeconds));
        throw new AppError(429, 'RATE_LIMITED', 'Too many attempts for this account; try again later');
      }
      reservations.set(request, result.reservation);
    },
    onResponse: async (request, reply) => {
      const reservation = reservations.get(request);
      if (reservation && !counts(reply.statusCode)) {
        counter.release(reservation);
      }
    },
  };
};

const actorKeyOf = (request: FastifyRequest): string => {
  const { principal } = request;
  switch (principal.kind) {
    case 'admin':
      return `admin:${principal.adminUserId}`;
    case 'token':
      return `token:${principal.tokenId}`;
    default:
      return `ip:${request.ip}`;
  }
};

/**
 * A limit per signed-in actor (admin user or API token) instead of per IP, for expensive endpoints (assist
 * calls a paid model). Runs as a preHandler after authentication. In-memory, per process (ADR 0008).
 */
export const createPerActorRateLimit = (
  app: FastifyInstance,
  scope: string,
  { max, timeWindow }: { max: number; timeWindow: number },
): preHandlerAsyncHookHandler => {
  const limiter = app.createRateLimit({
    max,
    timeWindow,
    keyGenerator: (request) => `${scope}:${actorKeyOf(request)}`,
  });
  return async (request, reply) => {
    const result = await limiter(request);
    if (!result.isAllowed && result.isExceeded) {
      void reply.header('retry-after', String(Math.max(1, result.ttlInSeconds)));
      throw new AppError(429, 'RATE_LIMITED', `Too many ${scope} requests; try again in a minute`);
    }
  };
};

/**
 * Limits per token (or admin) on `/promotion-export` (plan promotion §8), on top of the global per-IP one. A
 * pull reads the capabilities, the bundle (once for its dry run, once for the pull) and each media file the
 * bundle names (at most `PROMOTION_MAX_MEDIA_FILES`); building a bundle hashes every item, so it has the
 * tightest limit.
 */
export const PROMOTION_EXPORT_RATE_LIMITS = {
  read: { max: 120, timeWindow: 60_000 },
  bundle: { max: 20, timeWindow: 60_000 },
  media: { max: 600, timeWindow: 60_000 },
} as const;

/** The per-actor preHandlers of `/promotion-export`, one per limit above (each keyed apart). */
export const createPromotionExportRateLimits = (
  app: FastifyInstance,
): Record<keyof typeof PROMOTION_EXPORT_RATE_LIMITS, preHandlerAsyncHookHandler> => ({
  read: createPerActorRateLimit(app, 'change set export', PROMOTION_EXPORT_RATE_LIMITS.read),
  bundle: createPerActorRateLimit(app, 'change set bundle', PROMOTION_EXPORT_RATE_LIMITS.bundle),
  media: createPerActorRateLimit(app, 'change set media', PROMOTION_EXPORT_RATE_LIMITS.media),
});
