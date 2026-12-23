import type { EntryReferrers } from '@shapio/client';
import type { ModelDefinition } from '@shapio/schema';
import type { UseQueryResult } from '@tanstack/react-query';
import { Link2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '@/components/EmptyState';
import { ErrorState } from '@/components/ErrorState';
import { Skeleton } from '@/components/ui/skeleton';
import { DrawerSection } from '../DrawerSection';
import { linkedFromGroups, linkedFromTotal } from '../helpers/linkedFrom';
import { OtherWorkspaces } from '../ReferencedAlert/OtherWorkspaces';
import { Group } from './Group';

type LinkedFromProps = {
  query: UseQueryResult<EntryReferrers>;
  models: ReadonlyMap<string, ModelDefinition>;
};

/**
 * "Linked from" in the settings drawer: how many entries link to this one, then those the person may read
 * grouped by content type, each a link to its entry, and links from other workspaces counted. Read-only.
 */
export const LinkedFrom = ({ query, models }: LinkedFromProps) => {
  const { t } = useTranslation();
  const body = () => {
    if (query.isPending) {
      // Placeholders only, not a live region: a modal opened over the drawer (the history sheet that
      // `?revision=` opens on load) hides the drawer from assistive technology, and a live region would keep
      // it exposed.
      return (
        <div aria-busy="true" className="space-y-2">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      );
    }
    if (query.isError) {
      return <ErrorState error={query.error} onRetry={() => void query.refetch()} size="panel" />;
    }
    const groups = linkedFromGroups(query.data, models);
    const total = linkedFromTotal(groups);
    const elsewhere = query.data.otherWorkspaces;
    if (total === 0 && elsewhere.entries === 0) {
      return <EmptyState compact icon={Link2} title={t('entry.links.empty')} />;
    }
    return (
      <div className="space-y-2">
        {total > 0 ? <p className="text-sm">{t('entry.links.summary', { count: total })}</p> : null}
        {groups.map((group) => (
          <Group key={group.model.id} group={group} />
        ))}
        {elsewhere.entries > 0 ? (
          <div className="pt-2 text-sm">
            {total === 0 ? (
              <p>{t('sharedEntries.referenced.linkNote', { count: elsewhere.entries })}</p>
            ) : null}
            <OtherWorkspaces links={elsewhere} also={total > 0} />
          </div>
        ) : null}
      </div>
    );
  };
  return (
    <DrawerSection id="entry-settings-links" title={t('entry.links.title')}>
      {body()}
    </DrawerSection>
  );
};
