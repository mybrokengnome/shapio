import type { FieldDefinition } from '@shapio/schema';
import {
  everyRowReadMask,
  maskAllows,
  matchesRowFilter,
  rowReadMask,
  type EntryOwnership,
} from '../content/compiler/policy.js';
import type { ContentModel } from '../content/model.js';
import type { PermissionEvaluator, PermissionExecutor, Policy, Principal } from '../permissions/types.js';
import { hasUnrestrictedGrant } from '../permissions/unrestrictedGrant.js';

/**
 * What a reader of a change set (its items, review, timeline) or of a pull's dry run may see of one entry
 * (security review H3, correctness review 9): the fields its read grant allows on that entry, row condition
 * and row-conditioned masks included. An entry that does not exist here yet passes no row condition (nobody
 * owns it). Titles follow the same rule (`readableTitleOf` in changeSetViews.ts).
 */
export type ReadAccessContext = { permissions: PermissionEvaluator; actor: Principal };

/** The fields of `model` the reader may read on `entry` (null: not on this instance yet). */
export type ReadableFieldsOf = (
  model: ContentModel | undefined,
  modelId: string,
  entry: EntryOwnership | null,
) => Promise<readonly FieldDefinition[]>;

const fieldsFor = (
  policy: Policy,
  actor: Principal,
  model: ContentModel,
  entry: EntryOwnership | null,
): readonly FieldDefinition[] => {
  if (!policy.allowed) {
    return [];
  }
  if (policy.rowFilter !== null && (entry === null || !matchesRowFilter(policy.rowFilter, actor, entry))) {
    return [];
  }
  const mask = entry === null ? everyRowReadMask(policy) : rowReadMask(policy, actor, entry);
  return model.definition.fields.filter((field) => maskAllows(mask, field));
};

/**
 * A lookup that evaluates each model's read policy once (a change set names many entries of few models).
 * Inside a transaction, pass it as `executor` so the policy reads run on it, not on a second pooled connection.
 */
export const createReadableFieldsOf = (
  context: ReadAccessContext,
  executor?: PermissionExecutor,
): ReadableFieldsOf => {
  const policies = new Map<string, Promise<Policy>>();
  return async (model, modelId, entry) => {
    if (!model) {
      return [];
    }
    let policy = policies.get(modelId);
    if (!policy) {
      policy = context.permissions.evaluate(context.actor, { action: 'read', modelId }, executor);
      policies.set(modelId, policy);
    }
    return fieldsFor(await policy, context.actor, model, entry);
  };
};

/**
 * Whether the reader may read every field of every entry of a model: a read grant that names no fields, with
 * no row condition and no per-row masks. Decided from the model's policy alone, so the answer never depends on
 * whether a given entry exists (security review N2). A lookup that evaluates each model's policy once.
 */
export type FullReadOf = (modelId: string) => Promise<boolean>;

export const createFullReadOf = (context: ReadAccessContext): FullReadOf => {
  const decided = new Map<string, Promise<boolean>>();
  return (modelId) => {
    let known = decided.get(modelId);
    if (!known) {
      known = context.permissions
        .evaluate(context.actor, { action: 'read', modelId })
        .then(
          (policy) =>
            hasUnrestrictedGrant(policy, 'read') && policy.rowFilter === null && policy.rowReadMasks === null,
        );
      decided.set(modelId, known);
    }
    return known;
  };
};
