import type { RequestFn } from '../request.js';
import { ADMIN_PATHS, withId } from './paths.js';
import type {
  CreateEnvironmentInput,
  DryRunInput,
  Environment,
  EnvironmentTestResult,
  IncomingPage,
  IncomingQuery,
  PromotionDryRun,
  UpdateEnvironmentInput,
} from './promotionTypes.js';
import { toQueryString } from './query.js';

const environmentPath = (id: string) => withId(ADMIN_PATHS.environments, id);

/**
 * Environments (plan promotion §4.2): the upstream instances the request's workspace pulls shipped change sets
 * from. Managing them needs `deployments.manage`; reading them, their incoming sets, and a dry run need
 * `changes.manage`. Responses never carry the token.
 */
export const createEnvironmentsApi = (request: RequestFn) => ({
  environments: {
    list: () => request<Environment[]>(ADMIN_PATHS.environments),
    get: (id: string) => request<Environment>(environmentPath(id)),
    create: (body: CreateEnvironmentInput) =>
      request<Environment>(ADMIN_PATHS.environments, { method: 'POST', body }),
    /** 409 when the environment changed since `expectedVersion`. */
    update: (id: string, body: UpdateEnvironmentInput) =>
      request<Environment>(environmentPath(id), { method: 'PATCH', body }),
    /** Refused (409) while a pull through it is still running. */
    remove: (id: string) => request<void>(environmentPath(id), { method: 'DELETE' }),
    /** Reaches the upstream and runs the checks a pull makes (version, workspace, and export-only token). */
    test: (id: string) => request<EnvironmentTestResult>(`${environmentPath(id)}/test`, { method: 'POST' }),
    /** The upstream's shipped change sets, newest first, each marked when it was pulled here. */
    incoming: (id: string, query: IncomingQuery = {}) =>
      request<IncomingPage>(`${environmentPath(id)}/incoming${toQueryString(query)}`),
    /** The plan of pulling one upstream set (conflicts, rights, and what the ship will ask); writes nothing. */
    dryRun: (id: string, body: DryRunInput) =>
      request<PromotionDryRun>(`${environmentPath(id)}/dry-run`, { method: 'POST', body }),
  },
});
