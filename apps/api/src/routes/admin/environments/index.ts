import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { PROMOTION_ROUTE_RATE_LIMIT } from '../../../constants/promotion.js';
import * as handlers from '../../../controllers/environments.js';
import { declareSiteScope } from '../../../plugins/siteResolution.js';
import { createOutboundPromotionLimit } from './outboundLimit.js';
import * as schemas from './schemas.js';

/**
 * /api/admin/environments (plan promotion §4.2): the upstreams this workspace pulls change sets from.
 * Managing them needs `deployments.manage`; reading them, their incoming sets and a dry run need
 * `changes.manage` (the dry run's plan also checks the rights the set needs, with the caller's grants).
 */
export const adminEnvironmentsRoutes: FastifyPluginAsyncTypebox = async (app) => {
  declareSiteScope(app, 'site');
  const canRead = app.requireAnyGlobalPermission(['changes.manage', 'deployments.manage']);
  const canPull = app.requireGlobalPermission('changes.manage');
  const read = { preHandler: canRead };
  const audited = (action: string) => ({
    preHandler: app.requireGlobalPermission('deployments.manage'),
    config: { rateLimit: PROMOTION_ROUTE_RATE_LIMIT, audit: { action } },
  });
  // Calls the upstream: limited per admin or token (PROMOTION_RATE_LIMIT_MAX), after the permission check.
  const limit = createOutboundPromotionLimit(app);
  const outbound = (permission: typeof canRead) => ({
    preHandler: [permission, limit],
    config: { audit: { exempt: 'read-only request to the upstream; changes nothing here' } },
  });

  app.get('/', { schema: schemas.listEnvironmentsSchema, ...read }, handlers.listEnvironments);
  app.post(
    '/',
    { schema: schemas.createEnvironmentSchema, ...audited('environment.create') },
    handlers.createEnvironment,
  );
  app.get('/:id', { schema: schemas.getEnvironmentSchema, ...read }, handlers.getEnvironment);
  app.patch(
    '/:id',
    { schema: schemas.updateEnvironmentSchema, ...audited('environment.update') },
    handlers.updateEnvironment,
  );
  app.delete(
    '/:id',
    { schema: schemas.deleteEnvironmentSchema, ...audited('environment.delete') },
    handlers.deleteEnvironment,
  );
  // POST /:id/test: the upstream's capabilities and the checks a pull makes
  app.post(
    '/:id/test',
    { schema: schemas.testEnvironmentSchema, ...outbound(canRead) },
    handlers.testEnvironment,
  );
  // GET /:id/incoming?cursor=: the upstream's shipped sets, marked when pulled here
  app.get(
    '/:id/incoming',
    { schema: schemas.incomingSchema, preHandler: [canPull, limit] },
    handlers.listIncoming,
  );
  // POST /:id/dry-run { changeSetId, overwrite? }: the plan of a pull; writes nothing
  app.post('/:id/dry-run', { schema: schemas.dryRunSchema, ...outbound(canPull) }, handlers.dryRun);
};
