import type { PromotionPlanView } from './plan.js';

/**
 * What a pull keeps of its plan on the `promotions` row (security review M1): IDs, actions, statuses, reasons
 * and counts, never a field value, a title, a diff or a definition body. Every user who may see the pull reads
 * this row, so anything richer is computed again through the reader's own rights (the dry run).
 */
export type PromotionPlanSummary = {
  bundleDigest: string;
  ok: boolean;
  conflicts: number;
  definitions: Array<{
    id: string;
    kind: string;
    action: PromotionPlanView['definitions'][number]['action'];
    reason: string | null;
    dependency: boolean;
  }>;
  entries: Array<{
    entryId: string;
    modelId: string;
    locale: string;
    action: 'publish' | 'unpublish';
    status: PromotionPlanView['entries'][number]['status'];
    reason: string | null;
  }>;
  media: { files: number; folders: number; conflicts: Array<{ assetId: string; reason: string }> };
  permissions: { refused: Array<{ kind: string; id: string | null; action: string }> };
};

export const summarizePlan = (view: PromotionPlanView): PromotionPlanSummary => ({
  bundleDigest: view.bundleDigest,
  ok: view.ok,
  conflicts: view.conflicts,
  definitions: view.definitions.map((item) => ({
    id: item.id,
    kind: item.kind,
    action: item.action,
    reason: item.reason,
    dependency: item.dependency,
  })),
  entries: view.entries.map((item) => ({
    entryId: item.entryId,
    modelId: item.modelId,
    locale: item.locale,
    action: item.action,
    status: item.status,
    reason: item.reason,
  })),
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
