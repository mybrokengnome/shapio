import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { declareSiteScope } from '../../../plugins/siteResolution.js';

/**
 * /api/admin/promotion-export (plan promotion §4.1): what an instance pulling change sets reads from this one.
 * GET only, `changes.export`, rate limited per token: capabilities, shipped sets, a set's bundle, and the
 * media files that bundle references. Routes arrive with WP2.
 */
export const adminPromotionExportRoutes: FastifyPluginAsyncTypebox = async (app) => {
  declareSiteScope(app, 'site');
};
