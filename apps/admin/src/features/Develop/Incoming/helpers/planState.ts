import {
  isDefinitionOverwritable,
  isOverwritable,
  type PromotionOverwrite,
  type PromotionPlan,
  type PromotionPlanDefinition,
  type PromotionPlanEntry,
} from '@shapio/client';

const STALE_OVERWRITE = 'staleOverwrite';

/** The overwrite choices of a dry run, keyed by `entryKey` or `definitionKey`, as the request sends them. */
export type OverwriteChoices = ReadonlyMap<string, PromotionOverwrite>;

/** One entry locale of a plan, as the overwrite choices key it. */
export const entryKey = (entry: Pick<PromotionPlanEntry, 'entryId' | 'locale'>) =>
  `${entry.entryId}/${entry.locale}`;

/** A definition, as the choices key it (beside entry keys, which hold a `/`). */
export const definitionKey = (definition: Pick<PromotionPlanDefinition, 'id'>) =>
  `definition:${definition.id}`;

/**
 * A definition the set's entries need that differs here (`definitionDiffers`), or whose upstream version was
 * chosen already (`overwrite`): the dry run offers the upstream's version, the way an entry published here since
 * can be overwritten. Any other definition conflict is fixed here first.
 */
export const canUseUpstream = (definition: PromotionPlanDefinition) =>
  definition.dependency && (isDefinitionOverwritable(definition.reason) || definition.overwrite);

/**
 * An entry published on this workspace since (`changedOnTarget`), one live upstream that does not exist here
 * (`missingOnTarget`), or one chosen to overwrite already: every other conflict (another workspace's or model's
 * entry, a missing locale...) is fixed on this workspace first.
 */
export const canOverwrite = (entry: PromotionPlanEntry) =>
  entry.targetPin !== null &&
  ((entry.status === 'conflict' && isOverwritable(entry.reason)) || entry.overwrite);

/** The choice for a definition, when it was made against the definition as this plan sees it now. */
export const definitionChoice = (
  definition: PromotionPlanDefinition,
  choices: OverwriteChoices,
): PromotionOverwrite | undefined => {
  const choice = choices.get(definitionKey(definition));
  return choice && choice.targetPin === definition.targetPin ? choice : undefined;
};

/** The choice for an entry locale, when it was made against its content as this plan sees it now. */
export const entryChoice = (
  entry: PromotionPlanEntry,
  choices: OverwriteChoices,
): PromotionOverwrite | undefined => {
  const choice = choices.get(entryKey(entry));
  return choice && choice.targetPin === entry.targetPin ? choice : undefined;
};

/** The choice to send for a definition: use the upstream's version over the one here (its pin now). */
export const definitionOverwriteOf = (definition: PromotionPlanDefinition): PromotionOverwrite => ({
  definitionId: definition.id,
  targetPin: definition.targetPin,
});

/**
 * The choice to send for an entry locale: overwrite this workspace's content (its pin now). Null for an entry
 * the plan says nothing about (`restricted`, no pin).
 */
export const entryOverwriteOf = (entry: PromotionPlanEntry): PromotionOverwrite | null =>
  entry.targetPin === null
    ? null
    : { entryId: entry.entryId, locale: entry.locale, targetPin: entry.targetPin };

/**
 * The choices the plan calls out of date (`staleOverwrite`: the state here changed since the dry run that offered
 * them, or the server's signing secret did), by their keys. Dropping them runs the dry run again without them.
 */
export const staleChoiceKeys = (plan: PromotionPlan): string[] => [
  ...plan.entries.filter((entry) => entry.reason === STALE_OVERWRITE).map(entryKey),
  ...plan.definitions.filter((definition) => definition.reason === STALE_OVERWRITE).map(definitionKey),
];

/** Entry locales of content types the caller may not read in full: the plan says nothing else about them. */
export const restrictedCount = (plan: PromotionPlan) =>
  plan.entries.filter((entry) => entry.status === 'restricted').length;

/** What still stops the pull, per kind; all zero means it can go. */
export type PlanBlockers = {
  /** Definition conflicts that can't be replaced with the upstream's version. */
  definitions: number;
  /** Definitions the entries need that differ here, and weren't chosen to take the upstream's version. */
  unchosenDefinitions: number;
  /** Entry conflicts that can't be overwritten. */
  entries: number;
  /** Entries that can be overwritten but weren't chosen. */
  unchosen: number;
  /** Entries of content types the caller may not read in full (a refused read right says so too). */
  restricted: number;
  media: number;
  refused: number;
};

export const planBlockers = (plan: PromotionPlan, choices: OverwriteChoices): PlanBlockers => {
  const conflicts = plan.entries.filter((entry) => entry.status === 'conflict');
  const definitionConflicts = plan.definitions.filter((definition) => definition.action === 'conflict');
  return {
    definitions: definitionConflicts.filter((definition) => !canUseUpstream(definition)).length,
    unchosenDefinitions: plan.definitions.filter(
      (definition) => canUseUpstream(definition) && !definitionChoice(definition, choices),
    ).length,
    entries: conflicts.filter((entry) => !canOverwrite(entry)).length,
    unchosen: plan.entries.filter((entry) => canOverwrite(entry) && !entryChoice(entry, choices)).length,
    restricted: restrictedCount(plan),
    media: plan.media.conflicts.length,
    refused: plan.permissions.refused.length,
  };
};

export const isBlocked = (blockers: PlanBlockers) => Object.values(blockers).some((count) => count > 0);

/**
 * The overwrites the dry run and the pull send: the chosen entries and definitions the plan still offers, each
 * with the pin of this workspace's state the plan saw.
 */
export const overwritesOf = (plan: PromotionPlan, choices: OverwriteChoices): PromotionOverwrite[] => [
  ...plan.entries.flatMap((entry) => (canOverwrite(entry) ? (entryChoice(entry, choices) ?? []) : [])),
  ...plan.definitions.flatMap((definition) =>
    canUseUpstream(definition) ? (definitionChoice(definition, choices) ?? []) : [],
  ),
];

/** How many of the overwrites replace entry locales, and how many replace definitions. */
export const overwriteCounts = (overwrites: readonly PromotionOverwrite[]) => {
  const definitions = overwrites.filter((overwrite) => 'definitionId' in overwrite).length;
  return { entries: overwrites.length - definitions, definitions };
};

/**
 * What the pull brings: definitions it changes (skips left out), entry locales that change (unchanged left
 * out), and media files to copy.
 */
export const planCounts = (plan: PromotionPlan) => ({
  definitions: plan.definitions.filter((definition) => definition.action !== 'skip').length,
  entries: plan.entries.filter((entry) => entry.status !== 'unchanged').length,
  media: plan.media.files.length,
  bytes: plan.media.files.reduce((total, file) => total + file.sizeBytes, 0),
});
