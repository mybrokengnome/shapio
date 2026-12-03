import type { PromotionPlanEntry } from '@shapio/client';
import type { EntryDiffItem } from '../../ChangeSet/EntryDiffCard';

/**
 * A planned entry locale as the change set's entry card shows it. The plan carries raw values only (no field
 * types, no readable summaries), so values show as stored; without a title the card names the entry by its ID.
 */
export const toEntryDiffItem = (entry: PromotionPlanEntry): EntryDiffItem => ({
  entryId: entry.entryId,
  modelKey: entry.modelApiKey,
  title: entry.title,
  locale: entry.locale,
  action: entry.action,
  fields: entry.fields.map((field) => ({
    ...field,
    type: 'json',
    summary: { before: null, after: null },
  })),
  issues: [],
});
