import { History } from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useChangeSet, useChangeSetTimeline } from '@/api/changeSets';
import { EmptyState } from '@/components/EmptyState';
import { QueryView } from '@/components/QueryView';
import type { TimelineEntry } from './DraftKept';
import { EventRow } from './EventRow';

type TimelineTabProps = { changeSetId: string };

/** What happened to the set, oldest first: created, items added, scheduled, shipped (→ snapshot), deploys. */
export const TimelineTab = ({ changeSetId }: TimelineTabProps) => {
  const { t } = useTranslation();
  const timeline = useChangeSetTimeline(changeSetId);
  // The set is already loaded by its page: this reads the cache.
  const items = useChangeSet(changeSetId).data?.items;
  const entries = useMemo(
    () =>
      new Map<string, TimelineEntry>(
        (items ?? []).flatMap((item) =>
          item.kind === 'entry'
            ? [[item.entryId, { modelKey: item.modelKey, title: item.title, newEntry: item.newEntry }]]
            : [],
        ),
      ),
    [items],
  );
  return (
    <QueryView
      query={timeline}
      isEmpty={(events) => events.length === 0}
      empty={<EmptyState icon={History} title={t('changes.timeline.empty')} />}
    >
      {(events) => (
        <ol aria-label={t('changes.tabs.timeline')} className="rounded-xl border bg-card p-5 pb-0">
          {events.map((event, index) => (
            <EventRow
              key={`${event.at}-${event.kind}-${index}`}
              event={event}
              last={index === events.length - 1}
              entries={entries}
            />
          ))}
        </ol>
      )}
    </QueryView>
  );
};
