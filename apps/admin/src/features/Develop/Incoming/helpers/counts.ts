import type { IncomingChangeSet } from '@shapio/client';
import { i18next } from '@/app/i18n';

/** "2 entries · 1 schema change", leaving out what the set doesn't hold. */
export const describeCounts = (counts: IncomingChangeSet['counts']) =>
  [
    counts.entries ? i18next.t('incoming.counts.entries', { count: counts.entries }) : '',
    counts.schema ? i18next.t('incoming.counts.definitions', { count: counts.schema }) : '',
  ]
    .filter(Boolean)
    .join(' · ') || i18next.t('incoming.counts.none');
