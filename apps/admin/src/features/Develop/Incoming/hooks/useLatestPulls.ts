import type { Promotion } from '@shapio/client';
import { useMemo } from 'react';
import { usePromotions } from '@/api/promotions';

/**
 * The newest pull of each upstream set from this environment (polled while one runs), so each Incoming row
 * and the open set show how their last pull went.
 */
export const useLatestPulls = (environmentId: string) => {
  const promotions = usePromotions({ environmentId });
  const latestBySet = useMemo(() => {
    const latest = new Map<string, Promotion>();
    for (const promotion of promotions.data ?? []) {
      const known = latest.get(promotion.upstreamChangeSetId);
      if (!known || promotion.createdAt > known.createdAt) {
        latest.set(promotion.upstreamChangeSetId, promotion);
      }
    }
    return latest;
  }, [promotions.data]);
  return { latestBySet };
};
