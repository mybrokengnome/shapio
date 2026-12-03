import type { Environment } from '@shapio/client';
import { linkOptions } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { isActivePromotion } from '@/api/promotions';
import { Page } from '@/components/Page';
import { PageHeader } from '@/components/PageHeader';
import { DryRun } from '../DryRun';
import { useIncomingSearch } from '../hooks/useIncomingSearch';
import { useLatestPulls } from '../hooks/useLatestPulls';
import { usePullOutcome } from '../hooks/usePullOutcome';
import { PullStatus } from '../PullStatus';
import { Table } from '../Table';

type ViewProps = { environment: Environment };

/**
 * Incoming from one environment: the upstream's shipped sets, and for the one picked, its last pull (while it
 * runs and how it ended) and its dry run. A pull under way or done replaces the dry run; after a refusal,
 * failure or cancel the dry run shows again, run afresh.
 */
export const View = ({ environment }: ViewProps) => {
  const { t } = useTranslation();
  const search = useIncomingSearch();
  const { latestBySet } = useLatestPulls(environment.id);
  const latest = search.selectedSetId ? latestBySet.get(search.selectedSetId) : undefined;
  usePullOutcome(latest);
  const showDryRun =
    search.selectedSetId !== undefined &&
    !(latest && (isActivePromotion(latest) || latest.status === 'done'));
  return (
    <Page width="full">
      <PageHeader
        breadcrumb={[
          { label: t('changes.title'), link: linkOptions({ to: '/changes' }) },
          { label: t('publishing.nav.environments'), link: linkOptions({ to: '/publishing/environments' }) },
        ]}
        title={t('incoming.title', { name: environment.name })}
        meta={t('incoming.meta', { url: environment.url, workspace: environment.upstreamSiteKey })}
      />
      <Table
        environmentId={environment.id}
        cursor={search.cursor}
        pagerProps={search.pagerProps}
        selectedSetId={search.selectedSetId}
        latestBySet={latestBySet}
        onDryRun={search.openDryRun}
      />
      {latest ? <PullStatus promotion={latest} /> : null}
      {showDryRun && search.selectedSetId ? (
        <DryRun
          key={search.selectedSetId}
          environmentId={environment.id}
          changeSetId={search.selectedSetId}
          onClose={search.closeDryRun}
        />
      ) : null}
    </Page>
  );
};
