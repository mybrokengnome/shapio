import type { PromotionDryRun, PromotionOverwrite } from '@shapio/client';
import { Link } from '@tanstack/react-router';
import { Download, Loader2, RefreshCw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { FormError } from '@/components/FormError';
import { Panel } from '@/components/Panel';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { formatBytes } from '@/features/Media/helpers/formatBytes';
import { DetailList } from '@/features/Publishing/DetailList';
import { formatRelativeTime } from '@/helpers/formatDate';
import { isBlocked, overwriteCounts, planCounts, type PlanBlockers } from '../../helpers/planState';
import { Provenance } from '../../Provenance';
import { Notices } from '../Notices';

const LINK_CLASSES = 'font-semibold text-link underline-offset-4 hover:underline';

type SummaryProps = {
  plan: PromotionDryRun;
  blockers: PlanBlockers;
  /** The overwrites the pull sends. */
  overwrites: readonly PromotionOverwrite[];
  /** The dry run is running again: Pull waits for the plan it will send. */
  refreshing: boolean;
  onRefresh: () => void;
  onClose: () => void;
  pull: {
    pending: boolean;
    error: unknown;
    alreadyPulledSetId: string | null;
    onPull: () => void;
  };
};

/**
 * The dry run's head: what the set brings and where it came from, what stops the pull or what shipping will
 * ask for, and Pull (only once nothing blocks it).
 */
export const Summary = ({
  plan,
  blockers,
  overwrites,
  refreshing,
  onRefresh,
  onClose,
  pull,
}: SummaryProps) => {
  const { t } = useTranslation();
  const counts = planCounts(plan);
  const upstreamSet = plan.upstream.changeSet;
  const blocked = isBlocked(blockers);
  const replaces = overwriteCounts(overwrites);
  return (
    <Panel
      title={t('incoming.dryRunTitle', { title: upstreamSet.title })}
      description={t('incoming.dryRunDescription', {
        snapshot: upstreamSet.shippedSeq,
        at: formatRelativeTime(upstreamSet.shippedAt),
      })}
      bodyClassName="space-y-4"
      actions={
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="sm" disabled={refreshing} onClick={onRefresh}>
            {refreshing ? (
              <Loader2 className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw aria-hidden="true" />
            )}
            {t('incoming.runAgain')}
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label={t('incoming.closeDryRun')} onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        </div>
      }
    >
      {upstreamSet.promotedFrom ? <Provenance promotedFrom={upstreamSet.promotedFrom} /> : null}
      <DetailList
        className="sm:grid-cols-4"
        items={[
          { label: t('incoming.schemaChanges'), value: counts.definitions },
          { label: t('incoming.entryChanges'), value: counts.entries },
          {
            label: t('incoming.mediaFiles'),
            value:
              counts.media > 0
                ? t('incoming.mediaSize', { count: counts.media, size: formatBytes(counts.bytes) })
                : counts.media,
          },
          {
            label: t('incoming.thisWorkspace'),
            value: t('incoming.snapshot', { snapshot: plan.target.snapshot }),
          },
        ]}
      />
      <Notices plan={plan} blockers={blockers} />
      {pull.alreadyPulledSetId ? (
        <Alert variant="info" role="status">
          <AlertTitle>{t('incoming.alreadyPulledTitle')}</AlertTitle>
          <AlertDescription>
            <p>
              {t('incoming.alreadyPulled')}{' '}
              <Link
                to="/changes/$changeSetId"
                params={{ changeSetId: pull.alreadyPulledSetId }}
                className={LINK_CLASSES}
              >
                {t('incoming.openChangeSet')}
              </Link>
            </p>
          </AlertDescription>
        </Alert>
      ) : (
        <FormError error={pull.error} />
      )}
      <div className="flex flex-wrap items-center justify-end gap-3 border-t pt-4">
        <p className="mr-auto text-meta text-muted-foreground">
          {blocked && !pull.alreadyPulledSetId ? t('incoming.pullBlocked') : null}
          {!blocked && replaces.definitions > 0
            ? `${t('incoming.pullReplacesDefinitions', { count: replaces.definitions })} `
            : null}
          {!blocked && replaces.entries > 0
            ? `${t('incoming.pullOverwrites', { count: replaces.entries })} `
            : null}
          {!blocked ? t('incoming.pullArrivesOpen') : null}
        </p>
        <Button
          disabled={blocked || refreshing || pull.pending || pull.alreadyPulledSetId !== null}
          aria-busy={pull.pending || undefined}
          onClick={pull.onPull}
        >
          {pull.pending ? (
            <Loader2 className="animate-spin" aria-hidden="true" />
          ) : (
            <Download aria-hidden="true" />
          )}
          {pull.pending ? t('incoming.pulling') : t('incoming.pull')}
        </Button>
      </div>
    </Panel>
  );
};
