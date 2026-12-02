import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { declareSiteScope } from '../../../plugins/siteResolution.js';

/**
 * /api/admin/promotions (plan promotion §4.3): pulling a change set from an environment and following the
 * pull (`changes.manage` plus the rights the set needs). Routes arrive with WP5.
 */
export const adminPromotionsRoutes: FastifyPluginAsyncTypebox = async (app) => {
  declareSiteScope(app, 'site');
};
