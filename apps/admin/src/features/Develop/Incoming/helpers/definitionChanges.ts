import type { LensEffect, PromotionPlanDefinition } from '@shapio/client';
import {
  classifyChanges,
  diffDefinitions,
  parseDefinition,
  type ClassifiedChange,
  type SchemaDefinition,
} from '@shapio/schema';

/** A side of a planned definition as a definition, or null when it is absent or doesn't parse. */
const definitionOf = (raw: Record<string, unknown> | null): SchemaDefinition | null => {
  if (!raw) {
    return null;
  }
  const parsed = parseDefinition(raw);
  return parsed.ok ? parsed.definition : null;
};

export type DefinitionChanges = {
  before: SchemaDefinition | null;
  after: SchemaDefinition | null;
  /** From this workspace's version to the upstream's, classified the way the planner classifies them. */
  changes: ClassifiedChange[];
  /** The label of the upstream's version, else this workspace's, else the API ID, else the stable ID. */
  name: string;
};

/**
 * What a planned definition changes, worked out from both sides (the plan carries them whole). A side that
 * doesn't parse lists nothing: an `invalid` definition shows its issues instead.
 */
export const definitionChangesOf = (definition: PromotionPlanDefinition): DefinitionChanges => {
  const before = definitionOf(definition.before);
  const after = definitionOf(definition.after);
  const parsedBoth = (definition.before === null || before) && (definition.after === null || after);
  const changes =
    parsedBoth && definition.action !== 'skip'
      ? classifyChanges(diffDefinitions(before, after), { before, after })
      : [];
  return {
    before,
    after,
    changes,
    name: after?.label ?? before?.label ?? definition.apiKey ?? definition.id,
  };
};

/**
 * The server's older-client effect of the change at `index`: its `olderClientsEffects` follow its own `changes`,
 * so the effect is used only when that list lines up with the one worked out here (same length and kinds).
 */
export const olderClientsEffectAt = (
  definition: PromotionPlanDefinition,
  changes: readonly ClassifiedChange[],
  index: number,
): LensEffect | undefined => {
  const aligned =
    definition.changes.length === changes.length &&
    definition.changes.every((change, at) => change.kind === changes[at]?.kind);
  return aligned ? definition.olderClientsEffects[index] : undefined;
};
