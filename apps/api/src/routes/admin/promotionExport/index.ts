import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { EXPORT_ACTION } from '../../../constants/promotion.js';
import * as handlers from '../../../controllers/promotionExport.js';
import { declareSiteScope } from '../../../plugins/siteResolution.js';
import { createPromotionExportRateLimits } from '../rateLimits.js';
import * as schemas from './schemas.js';

/**
 * /api/admin/promotion-export (plan promotion §4.1): what an instance pulling change sets reads from this one.
 * GET only, `changes.export` (nothing else), rate limited per token: capabilities, shipped sets, a set's
 * bundle, and the media files that bundle references.
 */
export const adminPromotionExportRoutes: FastifyPluginAsyncTypebox = async (app) => {
  declareSiteScope(app, 'site');
  const allowed = app.requireGlobalPermission(EXPORT_ACTION);
  const limits = createPromotionExportRateLimits(app);

  // GET /capabilities → { shapioVersion, workspace, schemaVersion, snapshot, exportOnly }
  app.get(
    '/capabilities',
    { schema: schemas.capabilitiesSchema, preHandler: [allowed, limits.read] },
    handlers.getCapabilities,
  );
  // GET /change-sets?cursor=&limit= → the workspace's shipped sets, newest first
  app.get(
    '/change-sets',
    { schema: schemas.listShippedSchema, preHandler: [allowed, limits.read] },
    handlers.listShippedChangeSets,
  );
  // GET /change-sets/:id/bundle → the set's promotion bundle (NDJSON, streamed); audited (change_set.export)
  app.get(
    '/change-sets/:id/bundle',
    { schema: schemas.bundleSchema, preHandler: [allowed, limits.bundle] },
    handlers.getBundle,
  );
  // GET /change-sets/:id/media/:assetId → the original file of an asset the bundle names
  app.get(
    '/change-sets/:id/media/:assetId',
    { schema: schemas.mediaFileSchema, preHandler: [allowed, limits.media] },
    handlers.getMediaFile,
  );
};
