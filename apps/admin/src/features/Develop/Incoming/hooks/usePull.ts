import { ShapioApiError } from '@shapio/client';
import type { PromotionOverwrite } from '@shapio/client';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { hasErrorCode } from '@/api/errors';
import { PROMOTION_ERROR_CODES } from '@/api/promotionConstants';
import { usePullChangeSet } from '@/api/promotions';

/** The local set that already holds the upstream set (409 `PROMOTION_ALREADY_PULLED { changeSetId }`). */
const alreadyPulledSetOf = (error: unknown): string | null => {
  if (!(error instanceof ShapioApiError) || !hasErrorCode(error, PROMOTION_ERROR_CODES.alreadyPulled)) {
    return null;
  }
  const details: unknown = error.details;
  const id: unknown =
    typeof details === 'object' && details !== null ? Reflect.get(details, 'changeSetId') : null;
  return typeof id === 'string' ? id : null;
};

/**
 * Starts the pull of one upstream set with the chosen overwrites. The pull runs as a job: its progress comes
 * from the promotions list. A refusal is toasted and shown in place; an already pulled set links to it.
 */
export const usePull = (environmentId: string) => {
  const { t } = useTranslation();
  const pull = usePullChangeSet();
  return {
    pending: pull.isPending,
    error: pull.error,
    alreadyPulledSetId: alreadyPulledSetOf(pull.error),
    start: (changeSetId: string, overwrite: PromotionOverwrite[]) =>
      pull.mutate(
        { environmentId, changeSetId, ...(overwrite.length > 0 ? { overwrite } : {}) },
        { onSuccess: () => toast.success(t('incoming.pullStarted')) },
      ),
    reset: pull.reset,
  };
};
