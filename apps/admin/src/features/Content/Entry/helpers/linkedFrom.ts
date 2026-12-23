import type { EntryReferrer, EntryReferrers } from '@shapio/client';
import type { ModelDefinition } from '@shapio/schema';

/** The entries of one content type that link here: those listed, and how many in all. */
export type LinkedFromGroup = {
  model: ModelDefinition;
  entries: EntryReferrer[];
  /** Every entry of the type that links here, listed or not. */
  total: number;
};

/**
 * The linking entries grouped by content type, most first and ties by label. Types the schema doesn't know
 * (a change still on its way to the admin) are left out.
 */
export const linkedFromGroups = (
  data: Pick<EntryReferrers, 'referrers' | 'byModel'>,
  models: ReadonlyMap<string, ModelDefinition>,
): LinkedFromGroup[] =>
  data.byModel
    .flatMap(({ modelId, entries }) => {
      const model = models.get(modelId);
      return model
        ? [{ model, total: entries, entries: data.referrers.filter((item) => item.modelId === modelId) }]
        : [];
    })
    .sort((a, b) => b.total - a.total || a.model.label.localeCompare(b.model.label));

/** Every linking entry the groups count. */
export const linkedFromTotal = (groups: readonly LinkedFromGroup[]) =>
  groups.reduce((sum, group) => sum + group.total, 0);
