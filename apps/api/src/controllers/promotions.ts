import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ListPromotionsQuery, PullBody } from '../routes/admin/promotions/schemas.js';
import type { IdParams } from '../routes/schemas/adminIdentity.js';
import * as promotionsService from '../services/promotions.js';
import type { PromotionServiceContext } from '../services/promotions.js';
import { contentContextFor } from './contentContext.js';

/** The pull's service context: the request's content context, schema ports, publishing runtime and storage. */
export const promotionContextFor = async (request: FastifyRequest): Promise<PromotionServiceContext> => ({
  ...(await contentContextFor(request)),
  ports: request.server.schemaContent,
  runtime: request.server.publishing,
  storage: request.server.mediaStorage,
  maxUploadBytes: request.server.config.storage.maxUploadBytes,
  allowedTypes: request.server.config.storage.allowedTypes,
  log: request.log,
});

type ById = FastifyRequest<{ Params: IdParams }>;

export const startPull = async (request: FastifyRequest<{ Body: PullBody }>, reply: FastifyReply) =>
  reply.code(202).send(await promotionsService.startPull(await promotionContextFor(request), request.body));

export const listPromotions = async (request: FastifyRequest<{ Querystring: ListPromotionsQuery }>) => ({
  items: await promotionsService.listPromotions(await promotionContextFor(request), request.query),
});

export const getPromotion = async (request: ById) =>
  promotionsService.getPromotion(await promotionContextFor(request), request.params.id);

export const cancelPromotion = async (request: ById) =>
  promotionsService.cancelPromotion(await promotionContextFor(request), request.params.id);
