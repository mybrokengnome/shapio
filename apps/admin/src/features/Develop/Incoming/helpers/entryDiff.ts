import type { PromotionPlanEntry } from '@shapio/client';
import type { EntryDiffItem } from '../../ChangeSet/EntryDiffCard';

/**
 * A planned entry locale as the change set's entry card shows it: the plan's fields carry their types and the
 * server's readable summaries, like a review's; without a title the card names the entry by its ID.
 */
export const toEntryDiffItem = (entry: PromotionPlanEntry): EntryDiffItem => ({
  entryId: entry.entryId,
  modelKey: entry.modelApiKey,
  title: entry.title,
  locale: entry.locale,
  action: entry.action,
  fields: entry.fields,
  issues: [],
});
