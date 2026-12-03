import type { Promotion } from '@shapio/client';
import { Link } from '@tanstack/react-router';
import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { CANCELABLE_PROMOTION_STATUSES } from '@/api/promotionConstants';
import { useCancelPromotion } from '@/api/promotions';
import { InlineConfirm } from '@/components/InlineConfirm';
import { Panel } from '@/components/Panel';
import { StatusChip } from '@/components/StatusChip';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { describeStoredError } from '@/helpers/describeError';
import { formatRelativeTime } from '@/helpers/formatDate';
import { PROMOTION_STATUS_DISPLAY, PROMOTION_STEPS } from '../constants';

type PullStatusProps = { promotion: Promotion };

const stepOf = (promotion: Promotion) => (PROMOTION_STEPS as readonly string[]).indexOf(promotion.status);

/**
 * The last pull of the open set, as it runs (step and Cancel while nothing is created yet) and how it ended:
 * the arrived set (or nothing to change here, and no set), a refusal with its counts (the dry run shows the
 * rest), a failure in plain words, or canceled.
 */
export const PullStatus = ({ promotion }: PullStatusProps) => {
  const { t } = useTranslation();
  const cancel = useCancelPromotion();
  const display = PROMOTION_STATUS_DISPLAY[promotion.status];
  const step = stepOf(promotion);
  return (
    <Panel
      title={t('incoming.pullTitle', { title: promotion.upstreamTitle })}
      description={t('incoming.pullStartedAt', { at: formatRelativeTime(promotion.createdAt) })}
      actions={<StatusChip tone={display.tone} label={t(display.labelKey)} />}
      bodyClassName="space-y-3"
    >
      {step >= 0 ? (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm">
            {t('incoming.step', {
              step: step + 1,
              steps: PROMOTION_STEPS.length,
              label: t(display.labelKey),
            })}
          </p>
          {CANCELABLE_PROMOTION_STATUSES.has(promotion.status) ? (
            <InlineConfirm
              tone="default"
              title={t('incoming.cancelTitle')}
              description={t('incoming.cancelDescription')}
              confirmLabel={t('incoming.cancelPull')}
              onConfirm={() =>
                cancel.mutateAsync(promotion.id, { onSuccess: () => toast.success(t('incoming.canceled')) })
              }
              trigger={
                <Button variant="outline" size="sm">
                  {t('incoming.cancelPull')}
                </Button>
              }
            />
          ) : null}
        </div>
      ) : null}
      {promotion.status === 'done' && promotion.nothingToChange ? (
        <Alert variant="success" role="status">
          <CheckCircle2 aria-hidden="true" />
          <AlertDescription>{t('incoming.nothingToChange')}</AlertDescription>
        </Alert>
      ) : null}
      {promotion.status === 'done' && promotion.changeSetId ? (
        <Alert variant="success" role="status" className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <AlertDescription>{t('incoming.done')}</AlertDescription>
          </div>
          <Button asChild size="sm">
            <Link to="/changes/$changeSetId" params={{ changeSetId: promotion.changeSetId }}>
              {t('incoming.openChangeSet')}
            </Link>
          </Button>
        </Alert>
      ) : null}
      {promotion.status === 'refused' ? (
        <Alert variant="warning" role="status" className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <AlertDescription>
              {promotion.plan && promotion.plan.conflicts > 0 ? (
                <p>{t('incoming.refusedConflicts', { count: promotion.plan.conflicts })}</p>
              ) : null}
              {promotion.plan && promotion.plan.restrictedEntries > 0 ? (
                <p>{t('incoming.refused.restricted', { count: promotion.plan.restrictedEntries })}</p>
              ) : null}
              <p>{t('incoming.refusedPull')}</p>
            </AlertDescription>
          </div>
          {promotion.environmentId ? (
            <Button asChild size="sm" variant="outline">
              <Link
                to="/changes/incoming/$environmentId"
                params={{ environmentId: promotion.environmentId }}
                search={{ set: promotion.upstreamChangeSetId }}
              >
                {t('incoming.dryRunAgain')}
              </Link>
            </Button>
          ) : null}
        </Alert>
      ) : null}
      {promotion.status === 'failed' ? (
        <Alert variant="destructive" role="status">
          <XCircle aria-hidden="true" />
          <AlertDescription className="whitespace-pre-wrap">
            {promotion.error ? describeStoredError(promotion.error) : t('errors.unexpected')}
          </AlertDescription>
        </Alert>
      ) : null}
    </Panel>
  );
};
