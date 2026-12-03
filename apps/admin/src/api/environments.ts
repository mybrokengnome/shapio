import type {
  CreateEnvironmentInput,
  DryRunInput,
  Environment,
  EnvironmentTestResult,
  IncomingPage,
  PromotionOverwrite,
  PromotionDryRun,
  UpdateEnvironmentInput,
} from '@shapio/client';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from './client';
import { withCsrf } from './csrf';
import { queryKeys } from './queryKeys';

const ENVIRONMENTS_PATH = '/api/admin/environments';

const withId = (id: string, suffix = '') => `${ENVIRONMENTS_PATH}/${encodeURIComponent(id)}${suffix}`;

/**
 * `/api/admin/environments` (plan promotion §4.2) through the admin's transport (workspace header, CSRF
 * token, `ShapioApiError` on failure). Becomes `adminApi.environments` once `@shapio/client` has it (WP6).
 */
export const environmentsApi = {
  list: () => apiClient.request<Environment[]>(ENVIRONMENTS_PATH),
  create: (input: CreateEnvironmentInput) =>
    apiClient.request<Environment>(ENVIRONMENTS_PATH, { method: 'POST', body: input }),
  update: (id: string, input: UpdateEnvironmentInput) =>
    apiClient.request<Environment>(withId(id), { method: 'PATCH', body: input }),
  remove: (id: string) => apiClient.request<void>(withId(id), { method: 'DELETE' }),
  test: (id: string) => apiClient.request<EnvironmentTestResult>(withId(id, '/test'), { method: 'POST' }),
  incoming: (id: string, cursor?: string) =>
    apiClient.request<IncomingPage>(
      withId(id, `/incoming${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`),
    ),
  dryRun: (id: string, input: DryRunInput) =>
    apiClient.request<PromotionDryRun>(withId(id, '/dry-run'), { method: 'POST', body: input }),
};

const silent = { silent: true } as const;

/** Every environment of the workspace (`changes.manage` or `deployments.manage`), in their order. */
export const useEnvironments = (enabled = true) =>
  useQuery({
    queryKey: queryKeys.environments.list,
    queryFn: environmentsApi.list,
    enabled,
    meta: silent,
  });

/** One page of the upstream's shipped sets; the page on screen stays while the next loads. */
export const useIncomingChangeSets = (id: string, cursor: string | undefined) =>
  useQuery({
    queryKey: queryKeys.environments.incoming(id, cursor),
    queryFn: () => environmentsApi.incoming(id, cursor),
    placeholderData: keepPreviousData,
    meta: silent,
  });

/**
 * The dry run of pulling one upstream set: fetched when a set is picked, never cached (the target moves), not
 * retried (it downloads the bundle). Writes nothing. A new overwrite choice runs it again with the choices, and
 * the last plan stays on screen meanwhile.
 */
export const usePromotionDryRun = (
  id: string,
  changeSetId: string | undefined,
  overwrite: readonly PromotionOverwrite[] = [],
) =>
  useQuery({
    queryKey: queryKeys.environments.dryRun(id, changeSetId ?? '', overwrite),
    queryFn: () =>
      changeSetId
        ? withCsrf(() =>
            environmentsApi.dryRun(id, {
              changeSetId,
              ...(overwrite.length > 0 ? { overwrite: [...overwrite] } : {}),
            }),
          )
        : Promise.reject(new Error('No change set to dry run')),
    enabled: changeSetId !== undefined,
    placeholderData: keepPreviousData,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    meta: silent,
  });

const useInvalidateEnvironments = () => {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: queryKeys.environments.list });
};

export const useCreateEnvironment = () => {
  const invalidate = useInvalidateEnvironments();
  return useMutation({
    mutationKey: ['environments', 'create'],
    meta: silent,
    mutationFn: (input: CreateEnvironmentInput) => withCsrf(() => environmentsApi.create(input)),
    onSuccess: invalidate,
  });
};

/** 409 when `expectedVersion` is stale: the caller reloads and says so. */
export const useUpdateEnvironment = () => {
  const invalidate = useInvalidateEnvironments();
  return useMutation({
    mutationKey: ['environments', 'update'],
    meta: silent,
    mutationFn: ({ id, input }: { id: string; input: UpdateEnvironmentInput }) =>
      withCsrf(() => environmentsApi.update(id, input)),
    onSuccess: invalidate,
  });
};

/** Refused while a pull from the environment runs; the confirmation shows why. */
export const useDeleteEnvironment = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['environments', 'delete'],
    meta: silent,
    mutationFn: (id: string) => withCsrf(() => environmentsApi.remove(id)),
    onSuccess: (_result, id) => {
      queryClient.removeQueries({ queryKey: ['environments', id] });
      return queryClient.invalidateQueries({ queryKey: queryKeys.environments.list });
    },
  });
};

/** Reaches the upstream and checks version, workspace and token; the result is shown, not cached. */
export const useTestEnvironment = () =>
  useMutation({
    mutationKey: ['environments', 'test'],
    mutationFn: (id: string) => withCsrf(() => environmentsApi.test(id)),
  });
