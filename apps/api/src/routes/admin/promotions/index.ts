import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { PROMOTION_ROUTE_RATE_LIMIT } from '../../../constants/promotion.js';
import * as handlers from '../../../controllers/promotions.js';
import { declareSiteScope } from '../../../plugins/siteResolution.js';
import { createOutboundPromotionLimit } from '../environments/outboundLimit.js';
import * as schemas from './schemas.js';

/**
 * /api/admin/promotions (plan promotion §4.3): pulling a change set from an environment and following the
 * pull. Needs `changes.manage`; the rights the set needs (§2) are checked by the pull's plan with the
 * puller's grants, and a refused right ends the pull as `refused`.
 */
export const adminPromotionsRoutes: FastifyPluginAsyncTypebox = async (app) => {
  declareSiteScope(app, 'site');
  const canManage = app.requireGlobalPermission('changes.manage');
  const manage = { preHandler: canManage };
  const audited = (action: string) => ({
    ...manage,
    config: { rateLimit: PROMOTION_ROUTE_RATE_LIMIT, audit: { action } },
  });

  // POST / { environmentId, changeSetId, overwrite? }: 202 with the pull; 409 PROMOTION_ALREADY_PULLED
  app.post(
    '/',
    {
      schema: schemas.pullSchema,
      preHandler: [canManage, createOutboundPromotionLimit(app)],
      config: { audit: { action: 'promotion.request' } },
    },
    handlers.startPull,
  );
  app.get('/', { schema: schemas.listPromotionsSchema, ...manage }, handlers.listPromotions);
  app.get('/:id', { schema: schemas.getPromotionSchema, ...manage }, handlers.getPromotion);
  app.post(
    '/:id/cancel',
    { schema: schemas.cancelPromotionSchema, ...audited('promotion.cancel') },
    handlers.cancelPromotion,
  );
};
