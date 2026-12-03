import type { FastifyReply, FastifyRequest } from 'fastify';
import { PROMOTION_CONTENT_TYPE } from '../content/promotion/format.js';
import { toSiteActorContext } from '../helpers/requestContext.js';
import { getRequestSchema } from '../plugins/schemaSnapshot.js';
import { getRequestSite } from '../plugins/siteResolution.js';
import {
  PROMOTION_SHA256_HEADER,
  type ChangeSetParams,
  type ListShippedQuery,
  type MediaParams,
} from '../routes/admin/promotionExport/schemas.js';
import * as promotionExportService from '../services/promotionExport.js';
import type { PromotionExportContext } from '../services/promotionExport.js';

/** The export service context: the workspace's current schema view, storage and this instance's URL. */
const contextFor = async (request: FastifyRequest): Promise<PromotionExportContext> => {
  const { urls } = request.server;
  return {
    ...toSiteActorContext(request),
    db: request.server.db,
    site: getRequestSite(request),
    snapshot: await getRequestSchema(request),
    storage: request.server.mediaStorage,
    publicUrl: `${urls.publicUrl}${urls.basePath}`,
    log: request.log,
  };
};

export const getCapabilities = async (request: FastifyRequest) =>
  promotionExportService.getCapabilities(await contextFor(request));

export const listShippedChangeSets = async (request: FastifyRequest<{ Querystring: ListShippedQuery }>) =>
  promotionExportService.listShippedChangeSets(await contextFor(request), request.query);

export const getBundle = async (
  request: FastifyRequest<{ Params: ChangeSetParams }>,
  reply: FastifyReply,
) => {
  const stream = await promotionExportService.exportBundle(await contextFor(request), request.params.id);
  return reply
    .type(PROMOTION_CONTENT_TYPE)
    .header('content-disposition', `attachment; filename="shapio-change-set-${request.params.id}.ndjson"`)
    .header('cache-control', 'no-store')
    .send(stream);
};

export const getMediaFile = async (request: FastifyRequest<{ Params: MediaParams }>, reply: FastifyReply) => {
  const file = await promotionExportService.readMediaFile(
    await contextFor(request),
    request.params.id,
    request.params.assetId,
  );
  return reply
    .type('application/octet-stream')
    .header('content-length', file.sizeBytes)
    .header(PROMOTION_SHA256_HEADER, file.sha256)
    .header('cache-control', 'no-store')
    .send(file.stream);
};
