import type { Promotion, PromotionQuery, PullChangeSetInput } from '@shapio/client';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { PUBLISHING_POLL_INTERVAL_MS } from '@/constants/publishing';
import { apiClient } from './client';
import { withCsrf } from './csrf';
import { ACTIVE_PROMOTION_STATUSES, type PromotionList } from './promotionConstants';
import { queryKeys } from './queryKeys';

const PROMOTIONS_PATH = '/api/admin/promotions';

const withId = (id: string, suffix = '') => `${PROMOTIONS_PATH}/${encodeURIComponent(id)}${suffix}`;

const queryString = ({ environmentId, changeSetId }: PromotionQuery) => {
  const params = new URLSearchParams();
  if (environmentId) {
    params.set('environmentId', environmentId);
  }
  if (changeSetId) {
    params.set('changeSetId', changeSetId);
  }
  const text = params.toString();
  return text ? `?${text}` : '';
};

/**
 * `/api/admin/promotions` (plan promotion §4.3) through the admin's transport. Becomes `adminApi.promotions`
 * once `@shapio/client` has it (WP6).
 */
export const promotionsApi = {
  pull: (input: PullChangeSetInput) =>
    apiClient.request<Promotion>(PROMOTIONS_PATH, { method: 'POST', body: input }),
  list: (query: PromotionQuery) =>
    apiClient.request<PromotionList>(`${PROMOTIONS_PATH}${queryString(query)}`),
  get: (id: string) => apiClient.request<Promotion>(withId(id)),
  cancel: (id: string) => apiClient.request<Promotion>(withId(id, '/cancel'), { method: 'POST' }),
};

const silent = { silent: true } as const;

export const isActivePromotion = (promotion: Pick<Promotion, 'status'>) =>
  ACTIVE_PROMOTION_STATUSES.has(promotion.status);

const pollWhile = (active: boolean) => (active ? PUBLISHING_POLL_INTERVAL_MS : false);

/** A pull moved on: the environment's incoming marks and the change set lists follow it. */
const refreshAfterPull = (queryClient: QueryClient) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.promotions.all }),
    queryClient.invalidateQueries({ queryKey: queryKeys.environments.all }),
    queryClient.invalidateQueries({ queryKey: queryKeys.develop.changeSets.all }),
  ]);

/**
 * Pulls of one environment or of one arrived set, newest first; polled while one of them runs. Not silent:
 * no screen shows this list's failure in place, so it is toasted.
 */
export const usePromotions = (query: PromotionQuery, enabled = true) =>
  useQuery({
    queryKey: queryKeys.promotions.list(query),
    queryFn: () => promotionsApi.list(query),
    select: (list: PromotionList) => list.items,
    refetchInterval: (state) => pollWhile(state.state.data?.items.some(isActivePromotion) ?? false),
    enabled,
  });

/**
 * The pull that created an arrived set (its environment and upstream set), or undefined for a set no pull
 * created. Silent: the set's page works without it.
 */
export const useArrivedPromotion = (changeSetId: string, enabled: boolean) =>
  useQuery({
    queryKey: queryKeys.promotions.list({ changeSetId }),
    queryFn: () => promotionsApi.list({ changeSetId }),
    select: (list: PromotionList) => list.items.find((promotion) => promotion.changeSetId === changeSetId),
    enabled,
    staleTime: Infinity,
    meta: silent,
  });

/**
 * One pull, polled until it ends. When it ends the incoming marks and change set lists are refreshed (the
 * arrived set is new).
 */
export const usePromotion = (id: string | undefined) => {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: queryKeys.promotions.promotion(id ?? ''),
    queryFn: async () => {
      const key = queryKeys.promotions.promotion(id ?? '');
      const before = queryClient.getQueryData<Promotion>(key);
      const promotion = await promotionsApi.get(id ?? '');
      if (before && isActivePromotion(before) && !isActivePromotion(promotion)) {
        void refreshAfterPull(queryClient);
      }
      return promotion;
    },
    enabled: id !== undefined,
    refetchInterval: (state) => pollWhile(state.state.data ? isActivePromotion(state.state.data) : false),
    meta: silent,
  });
};

/**
 * Starts a pull (`202` with the row). 409 `PROMOTION_ALREADY_PULLED` when a local set holds the key. A failure
 * is toasted and the caller also shows it in place.
 */
export const usePullChangeSet = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['promotions', 'pull'],
    mutationFn: (input: PullChangeSetInput) => withCsrf(() => promotionsApi.pull(input)),
    onSuccess: (promotion) => {
      queryClient.setQueryData(queryKeys.promotions.promotion(promotion.id), promotion);
      return queryClient.invalidateQueries({ queryKey: queryKeys.promotions.all });
    },
  });
};

/** Stops a pull before it creates anything. */
export const useCancelPromotion = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['promotions', 'cancel'],
    mutationFn: (id: string) => withCsrf(() => promotionsApi.cancel(id)),
    onSuccess: (promotion) => {
      queryClient.setQueryData(queryKeys.promotions.promotion(promotion.id), promotion);
      return refreshAfterPull(queryClient);
    },
  });
};
