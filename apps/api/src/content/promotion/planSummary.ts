import type { PromotionPlanView } from './plan.js';

/**
 * What a pull keeps of its plan on the `promotions` row (security review M1, N2): per item only its IDs and its
 * status, plus counts; never a reason, a field value, a title, a diff or a definition body. Every user who may
 * see the pull reads this row: each reader sees the entry items of models they may read in full, and only a
 * count of the others (`restrictedEntries`, see `forReader`). Anything richer is computed again through the
 * reader's own rights (the dry run).
 */
export type PromotionPlanSummary = {
  bundleDigest: string;
  ok: boolean;
  conflicts: number;
  definitions: Array<{
    id: string;
    kind: string;
    action: PromotionPlanView['definitions'][number]['action'];
  }>;
  entries: Array<{
    entryId: string;
    modelId: string;
    locale: string;
    action: 'publish' | 'unpublish';
    status: PromotionPlanView['entries'][number]['status'];
  }>;
  /** Entry items left out for this reader: of models they may not read in full. */
  restrictedEntries: number;
  media: { files: number; folders: number; conflicts: Array<{ assetId: string; reason: string }> };
  permissions: { refused: Array<{ kind: string; id: string | null; action: string }> };
};

export const summarizePlan = (view: PromotionPlanView): PromotionPlanSummary => ({
  bundleDigest: view.bundleDigest,
  ok: view.ok,
  conflicts: view.conflicts,
  definitions: view.definitions.map((item) => ({ id: item.id, kind: item.kind, action: item.action })),
  entries: view.entries.map((item) => ({
    entryId: item.entryId,
    modelId: item.modelId,
    locale: item.locale,
    action: item.action,
    status: item.status,
  })),
  restrictedEntries: 0,
  media: {
    files: view.media.files.length,
    folders: view.media.folders,
    conflicts: view.media.conflicts.map((conflict) => ({
      assetId: conflict.assetId,
      reason: conflict.reason,
    })),
  },
  permissions: {
    refused: view.permissions.refused.map((refused) => ({
      kind: refused.kind,
      id: refused.id,
      action: refused.action,
    })),
  },
});

/**
 * A stored summary as one reader sees it: entry items of models the reader may not read in full are left out
 * and counted, whatever their status (a status could still say whether a guess about content here was right).
 * Fields a summary stored before this rule kept (reasons) are dropped.
 */
export const summaryForReader = async (
  summary: PromotionPlanSummary,
  fullReadOf: (modelId: string) => Promise<boolean>,
): Promise<PromotionPlanSummary> => {
  const entries: PromotionPlanSummary['entries'] = [];
  let restricted = summary.restrictedEntries ?? 0;
  for (const item of summary.entries) {
    if (await fullReadOf(item.modelId)) {
      const { entryId, modelId, locale, action, status } = item;
      entries.push({ entryId, modelId, locale, action, status });
    } else {
      restricted += 1;
    }
  }
  return {
    ...summary,
    definitions: summary.definitions.map(({ id, kind, action }) => ({ id, kind, action })),
    entries,
    restrictedEntries: restricted,
  };
};
