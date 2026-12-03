import type { Promotion } from '@shapio/client';
import { Link } from '@tanstack/react-router';
import { Inbox } from 'lucide-react';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { useIncomingChangeSets } from '@/api/environments';
import { CursorPager } from '@/components/CursorPager';
import { EmptyState } from '@/components/EmptyState';
import { QueryView } from '@/components/QueryView';
import { RowTitle } from '@/components/RowTitle';
import { TableCard } from '@/components/TableCard';
import { Button } from '@/components/ui/button';
import {
  Table as TableRoot,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatDateTime, formatRelativeTime } from '@/helpers/formatDate';
import { describeCounts } from '../helpers/counts';
import { directUpstreamOf, hopPlace } from '../helpers/provenance';
import { RowStatus } from '../RowStatus';

type TableProps = {
  environmentId: string;
  cursor: string | undefined;
  pagerProps: (nextCursor: string | null) => ComponentProps<typeof CursorPager>;
  selectedSetId: string | undefined;
  latestBySet: ReadonlyMap<string, Promotion>;
  onDryRun: (changeSetId: string) => void;
};

/** The upstream's shipped sets, newest first: when, which snapshot, what they hold, and whether pulled here. */
export const Table = ({
  environmentId,
  cursor,
  pagerProps,
  selectedSetId,
  latestBySet,
  onDryRun,
}: TableProps) => {
  const { t } = useTranslation();
  const incoming = useIncomingChangeSets(environmentId, cursor);
  return (
    <QueryView
      query={incoming}
      isEmpty={(data) => data.items.length === 0 && cursor === undefined}
      empty={
        <EmptyState icon={Inbox} title={t('incoming.empty')} description={t('incoming.emptyDescription')} />
      }
    >
      {(data) => (
        <TableCard footer={<CursorPager {...pagerProps(data.nextCursor)} />}>
          <TableRoot aria-label={t('incoming.tableLabel')}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('changes.fields.title')}</TableHead>
                <TableHead>{t('incoming.shipped')}</TableHead>
                <TableHead>{t('incoming.contents')}</TableHead>
                <TableHead>{t('changes.fields.status')}</TableHead>
                <TableHead className="text-right">{t('common.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.items.map((set) => (
                <TableRow key={set.id} data-state={set.id === selectedSetId ? 'selected' : undefined}>
                  <TableCell className="whitespace-normal">
                    <RowTitle>{set.title}</RowTitle>
                    {set.promotedFrom ? (
                      <span className="block text-meta text-muted-foreground">
                        {t('incoming.pulledThere', { place: hopPlace(directUpstreamOf(set.promotedFrom)) })}
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    <span title={formatDateTime(set.shippedAt)}>{formatRelativeTime(set.shippedAt)}</span>
                    <span className="block text-meta text-muted-foreground">
                      {t('incoming.snapshot', { snapshot: set.shippedSeq })}
                    </span>
                  </TableCell>
                  <TableCell className="text-meta whitespace-normal">{describeCounts(set.counts)}</TableCell>
                  <TableCell>
                    <RowStatus set={set} latest={latestBySet.get(set.id)} />
                  </TableCell>
                  <TableCell className="text-right">
                    {set.pulled ? (
                      <Button asChild variant="outline" size="sm">
                        <Link to="/changes/$changeSetId" params={{ changeSetId: set.pulled.changeSetId }}>
                          {t('incoming.openChangeSet')}
                        </Link>
                      </Button>
                    ) : (
                      <Button
                        variant={set.id === selectedSetId ? 'secondary' : 'outline'}
                        size="sm"
                        aria-label={t('incoming.dryRunNamed', { title: set.title })}
                        aria-pressed={set.id === selectedSetId}
                        onClick={() => onDryRun(set.id)}
                      >
                        {t('incoming.dryRun')}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </TableRoot>
        </TableCard>
      )}
    </QueryView>
  );
};
