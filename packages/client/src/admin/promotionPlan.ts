import type {
  PromotionDefinitionOverwrite,
  PromotionEntryOverwrite,
  PromotionOverwrite,
  PromotionPlan,
} from './promotionTypes.js';

/**
 * Entry conflicts an overwrite resolves: content published on this workspace since the upstream's
 * (`changedOnTarget`), or an entry that was live upstream and does not exist here (`missingOnTarget`, which
 * the overwrite creates). Every other reason is fixed on this workspace (or upstream) first.
 */
export const isOverwritable = (reason: string | null) =>
  reason === 'changedOnTarget' || reason === 'missingOnTarget';

/**
 * Definition conflicts the upstream's version resolves (`useUpstream` / `--use-upstream`): a content type the
 * set's entries need that differs here (`definitionDiffers`).
 */
export const isDefinitionOverwritable = (reason: string | null) => reason === 'definitionDiffers';

/**
 * What to take from the upstream where this workspace differs: an entry (its ID here or upstream, and one locale;
 * omitted: each of its locales in the plan), or a content type the set's entries need (`definition`: its ID or
 * API ID).
 */
export type OverwritePick = { entryId: string; locale?: string } | { definition: string };

export type OverwriteSelection = {
  /** What to send as `overwrite` (dry run and pull), with the plan's pin (`targetPin`) of this workspace's state. */
  overwrite: PromotionOverwrite[];
  /** Picks the plan holds no entry (or locale) or content type for. */
  missing: OverwritePick[];
  /** Picks where this workspace does not differ: nothing to overwrite. */
  unchanged: OverwritePick[];
};

type Found = { overwrites: PromotionOverwrite[]; matched: boolean };

const entryOverwrites = (plan: PromotionPlan, pick: { entryId: string; locale?: string }): Found => {
  const matches = plan.entries.filter(
    (item) =>
      (item.entryId === pick.entryId || item.upstreamEntryId === pick.entryId) &&
      (pick.locale === undefined || item.locale === pick.locale),
  );
  const overwrites = matches.flatMap((item): PromotionEntryOverwrite[] =>
    // A `restricted` item has no pin (and no reason): it can never be chosen.
    item.targetPin !== null && (isOverwritable(item.reason) || item.overwrite)
      ? [{ entryId: item.entryId, locale: item.locale, targetPin: item.targetPin }]
      : [],
  );
  return { overwrites, matched: matches.length > 0 };
};

const definitionOverwrites = (plan: PromotionPlan, pick: { definition: string }): Found => {
  const matches = plan.definitions.filter(
    (item) => item.id === pick.definition || item.apiKey === pick.definition,
  );
  const overwrites = matches.flatMap((item): PromotionDefinitionOverwrite[] =>
    isDefinitionOverwritable(item.reason) || item.overwrite
      ? [{ definitionId: item.id, targetPin: item.targetPin }]
      : [],
  );
  return { overwrites, matched: matches.length > 0 };
};

const keyOf = (overwrite: PromotionOverwrite) =>
  'entryId' in overwrite
    ? `entry:${overwrite.entryId}/${overwrite.locale}`
    : `definition:${overwrite.definitionId}`;

/**
 * The overwrites a dry run's plan allows for the picks, each with the plan's pin of this workspace's state:
 * entry locales an overwrite resolves (`isOverwritable`: changed here, or missing here), content types the
 * set's entries need that differ here (`isDefinitionOverwritable`), or ones already chosen. Send the result as
 * `overwrite` to the next dry run and to the pull.
 */
export const selectOverwrites = (
  plan: PromotionPlan,
  picks: readonly OverwritePick[],
): OverwriteSelection => {
  const chosen = new Map<string, PromotionOverwrite>();
  const missing: OverwritePick[] = [];
  const unchanged: OverwritePick[] = [];
  for (const pick of picks) {
    const found = 'definition' in pick ? definitionOverwrites(plan, pick) : entryOverwrites(plan, pick);
    if (!found.matched) {
      missing.push(pick);
    } else if (found.overwrites.length === 0) {
      unchanged.push(pick);
    }
    for (const overwrite of found.overwrites) {
      chosen.set(keyOf(overwrite), overwrite);
    }
  }
  return { overwrite: [...chosen.values()], missing, unchanged };
};
