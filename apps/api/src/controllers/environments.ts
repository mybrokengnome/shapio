import type { FastifyReply, FastifyRequest } from 'fastify';
import { toSiteActorContext } from '../helpers/requestContext.js';
import { getRequestSite } from '../plugins/siteResolution.js';
import type {
  CreateEnvironmentBody,
  DryRunBody,
  IncomingQuery,
  UpdateEnvironmentBody,
} from '../routes/admin/environments/schemas.js';
import type { IdParams } from '../routes/schemas/adminIdentity.js';
import * as environmentsService from '../services/environments.js';
import { dryRun as planDryRun } from '../services/promotions.js';
import { promotionContextFor } from './promotions.js';

type ById = FastifyRequest<{ Params: IdParams }>;

export const listEnvironments = async (request: FastifyRequest) =>
  environmentsService.listEnvironments(request.server.publishing, getRequestSite(request));

export const getEnvironment = async (request: ById) =>
  environmentsService.getEnvironment(request.server.publishing, getRequestSite(request), request.params.id);

export const createEnvironment = async (
  request: FastifyRequest<{ Body: CreateEnvironmentBody }>,
  reply: FastifyReply,
) =>
  reply
    .code(201)
    .send(
      await environmentsService.createEnvironment(
        request.server.publishing,
        toSiteActorContext(request),
        request.body,
      ),
    );

export const updateEnvironment = async (
  request: FastifyRequest<{ Params: IdParams; Body: UpdateEnvironmentBody }>,
) =>
  environmentsService.updateEnvironment(
    request.server.publishing,
    toSiteActorContext(request),
    request.params.id,
    request.body,
  );

export const deleteEnvironment = async (request: ById, reply: FastifyReply) => {
  await environmentsService.deleteEnvironment(
    request.server.publishing,
    toSiteActorContext(request),
    request.params.id,
  );
  return reply.code(204).send();
};

export const testEnvironment = async (request: ById) =>
  environmentsService.testEnvironment(request.server.publishing, getRequestSite(request), request.params.id);

export const listIncoming = async (
  request: FastifyRequest<{ Params: IdParams; Querystring: IncomingQuery }>,
) =>
  environmentsService.listIncoming(
    request.server.publishing,
    getRequestSite(request),
    request.params.id,
    request.query.cursor,
  );

export const dryRun = async (request: FastifyRequest<{ Params: IdParams; Body: DryRunBody }>) =>
  planDryRun(await promotionContextFor(request), request.params.id, request.body);
