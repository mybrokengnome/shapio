import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { declareSiteScope } from '../../../plugins/siteResolution.js';

/**
 * /api/admin/environments (plan promotion §4.2): the upstreams this workspace pulls change sets from
 * (`deployments.manage` to write, `changes.manage` to read), their test, their incoming sets, and the dry run.
 * Routes arrive with WP5.
 */
export const adminEnvironmentsRoutes: FastifyPluginAsyncTypebox = async (app) => {
  declareSiteScope(app, 'site');
};
