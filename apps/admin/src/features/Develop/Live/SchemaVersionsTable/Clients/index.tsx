import type { SchemaVersionUsageReader } from '@shapio/client';
import { useTranslation } from 'react-i18next';
import { StatusChip } from '@/components/StatusChip';
import { TextLink } from '@/components/TextLink';
import { formatDateTime, formatRelativeTime } from '@/helpers/formatDate';
import { usePrincipalLabel } from '@/hooks/usePrincipalLabel';

type ClientsProps = { readers: readonly SchemaVersionUsageReader[] };

/**
 * Who asked for one schema version: each client's name (a token's links to API tokens, where pins are
 * managed), whether it is pinned there now, its requests in the kept window, and its last one.
 */
export const Clients = ({ readers }: ClientsProps) => {
  const { t } = useTranslation();
  const principalLabel = usePrincipalLabel();
  return (
    <ul className="space-y-1">
      {readers.map((reader) => (
        <li key={reader.principalKey} className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {reader.tokenName ? (
            <TextLink to="/settings/api-tokens" className="font-semibold">
              {reader.tokenName}
            </TextLink>
          ) : (
            <span className="font-semibold">{principalLabel(reader.principalKey, reader.tokenName)}</span>
          )}
          {reader.pinned ? (
            <StatusChip tone="muted" size="sm" label={t('develop.principals.pinned')} />
          ) : null}
          <span className="text-meta text-muted-foreground">
            {reader.lastReadAt === null ? (
              t('develop.live.versions.notRequestedYet')
            ) : (
              <>
                {t('develop.live.versions.requests', { count: reader.reads })} ·{' '}
                <time dateTime={reader.lastReadAt} title={formatDateTime(reader.lastReadAt)}>
                  {formatRelativeTime(reader.lastReadAt)}
                </time>
              </>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
};
