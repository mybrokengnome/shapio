import { History } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSchemaVersionsInUse } from '@/api/usage';
import { EmptyState } from '@/components/EmptyState';
import { ErrorState } from '@/components/ErrorState';
import { InfoHint } from '@/components/InfoHint';
import { LoadingState } from '@/components/LoadingState';
import { Panel } from '@/components/Panel';
import { StatusChip } from '@/components/StatusChip';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatDateTime, formatRelativeTime } from '@/helpers/formatDate';
import { Clients } from './Clients';

/**
 * Every schema version requests named (or a token's pin chose) in the kept window, when each was last asked
 * for and by whom: the evidence to check before dropping support for an older version.
 */
export const SchemaVersionsTable = () => {
  const { t } = useTranslation();
  const usage = useSchemaVersionsInUse();
  const body = () => {
    if (usage.isPending) {
      return <LoadingState rows={2} />;
    }
    if (usage.error) {
      return <ErrorState error={usage.error} onRetry={() => void usage.refetch()} />;
    }
    if (usage.versions.length === 0) {
      return (
        <EmptyState
          icon={History}
          size="panel"
          title={t('develop.live.versions.empty', { count: usage.retentionDays })}
        />
      );
    }
    return (
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('develop.schemaVersion')}</TableHead>
            <TableHead>{t('develop.live.versions.lastRequested')}</TableHead>
            <TableHead>{t('develop.live.versions.clients')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {usage.versions.map((version) => (
            <TableRow key={version.schemaVersion} data-schema-version={version.schemaVersion}>
              <TableCell className="align-top whitespace-nowrap">
                <span className="flex items-center gap-2">
                  <span className="font-semibold tabular-nums">{version.schemaVersion}</span>
                  {version.current ? (
                    <StatusChip tone="success" size="sm" label={t('develop.live.versions.current')} />
                  ) : null}
                </span>
              </TableCell>
              <TableCell className="align-top whitespace-nowrap">
                {version.lastReadAt === null ? (
                  <span className="text-muted-foreground">{t('develop.live.versions.notRequestedYet')}</span>
                ) : (
                  <time dateTime={version.lastReadAt} title={formatDateTime(version.lastReadAt)}>
                    {formatRelativeTime(version.lastReadAt)}
                  </time>
                )}
              </TableCell>
              <TableCell className="align-top whitespace-normal">
                <Clients readers={version.readers} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    );
  };
  return (
    <Panel
      title={t('develop.live.versions.title')}
      actions={
        usage.isPending ? null : (
          <InfoHint about={t('develop.live.versions.title')}>
            {t('develop.live.versions.hint', { count: usage.retentionDays })}
          </InfoHint>
        )
      }
      flush
    >
      {usage.tracking ? null : (
        <p className="border-b px-5 py-2.5 text-meta text-muted-foreground">
          {t('develop.live.notTracking')}
        </p>
      )}
      {body()}
    </Panel>
  );
};
