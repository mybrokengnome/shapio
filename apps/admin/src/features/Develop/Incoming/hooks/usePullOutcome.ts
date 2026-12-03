import type { Promotion } from '@shapio/client';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { isActivePromotion } from '@/api/promotions';
import { queryKeys } from '@/api/queryKeys';
import { describeStoredError } from '@/helpers/describeError';

/**
 * When a pull ends while the page is open: the upstream list's pulled marks and the change set lists are
 * refreshed, and a toast says how it ended (the panel shows it too): arrived (or nothing to change), refused,
 * or failed, in plain words. A pull that had already ended when the page loaded changes nothing.
 */
export const usePullOutcome = (promotion: Promotion | undefined) => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const seenActive = useRef<string | null>(null);
  useEffect(() => {
    if (!promotion) {
      return;
    }
    if (isActivePromotion(promotion)) {
      seenActive.current = promotion.id;
      return;
    }
    if (seenActive.current !== promotion.id) {
      return;
    }
    seenActive.current = null;
    void queryClient.invalidateQueries({ queryKey: queryKeys.environments.all });
    void queryClient.invalidateQueries({ queryKey: queryKeys.develop.changeSets.all });
    if (promotion.status === 'done') {
      toast.success(promotion.nothingToChange ? t('incoming.nothingToChange') : t('incoming.done'));
    } else if (promotion.status === 'refused') {
      toast.warning(t('incoming.refusedPull'));
    } else if (promotion.status === 'failed') {
      toast.error(promotion.error ? describeStoredError(promotion.error) : t('errors.unexpected'));
    }
  }, [promotion, queryClient, t]);
};
