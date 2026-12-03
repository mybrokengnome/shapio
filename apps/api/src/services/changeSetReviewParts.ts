import type { DataType, DefinitionCategory, FieldDefinition, LensEffect } from '@shapio/schema';
import { REVIEW_USAGE_DAYS } from '../constants/publishing.js';
import type { EntryOwnership } from '../content/compiler/policy.js';
import type { ComponentLookup } from '../content/itemIds.js';
import type { ContentModel } from '../content/model.js';
import { valueWithoutItemIds } from '../content/withoutItemIds.js';
import type { ChangeSetRow } from '../repositories/changeSets.js';
import type { PlanImpact } from '../schema/planner/impact.js';
import type { ChangePlan } from '../schema/planner/plan.js';
import type { DraftPlan } from './changeSetPlanning.js';
import type { OlderClientsReview } from './changeSetReviewOlderClients.js';
import type { ChangeSetServiceContext } from './changeSets.js';
import type { ChangeSetView, SchemaOperation } from './changeSetViews.js';
import { createReadableFieldsOf } from './entryReadAccess.js';
import { seesEverySite } from './networkScope.js';
import { summarizeValue, type FieldSummary, type SummaryLookups } from './reviewSummary.js';
import type { NotRestorable } from './snapshotRestore.js';
import { consumersOf } from './usage.js';

/**
 * The parts of a change set review shared by an unshipped set's review (computed against the live state,
 * changeSetReview.ts) and a shipped set's (rebuilt from what its snapshot published, changeSetShippedReview.ts):
 * the response types, the field-level entry diff and the readers of fields a breaking change affects.
 */

export type Issue = { path: string; code: string; message: string };

export type ReviewEntryItem = {
  itemId: string;
  entryId: string;
  modelId: string;
  modelKey: string | null;
  title: string | null;
  locale: string;
  action: 'publish' | 'unpublish';
  sourceRevisionId: string | null;
  draftVersion: number | null;
  /** The item came with a pulled change set (plan promotion): it publishes the data it carries. */
  pulled: boolean;
  /** A pulled item whose entry does not exist here yet: the ship creates it. */
  newEntry: boolean;
  /** A pulled item that overwrites changes made here (the puller chose the upstream's version). */
  overwrites: boolean;
  liveState: 'unpublished' | 'published' | 'modified' | 'missing';
  /** Each changed field with its stored values and a readable summary of each (null when empty). */
  fields: Array<{
    fieldId: string;
    apiKey: string;
    label: string;
    type: DataType;
    before: unknown;
    after: unknown;
    summary: FieldSummary;
  }>;
  issues: Issue[];
};

export type ReviewSchemaItem = {
  itemId: string;
  draftId: string;
  definitionId: string;
  category: DefinitionCategory;
  apiKey: string;
  operation: SchemaOperation;
  baseVersion: number | null;
  activeVersion: number | null;
  stale: boolean;
  plan: ChangePlan | null;
  /**
   * Per change of `plan.changes`, in order: what a client on the version before it sees (plan schema-lenses;
   * the one-line wording when no reader names a version).
   */
  olderClientsEffects: LensEffect[];
  impact: PlanImpact | null;
  /**
   * Entries of the models the change affects, per site (sites plan §H, option a): the schema is shared, so
   * shipping converts every site's content and takes one snapshot on each affected site.
   */
  affectedEntriesBySite: Array<{ site: { id: string; key: string }; entries: number }>;
  issues: Issue[];
  alsoChangedIn: Array<{ id: string; title: string }>;
  /** A shipped set: the revision the draft replaced (null for a new definition, and for unshipped sets). */
  beforeRevisionId: string | null;
};

export type FieldConsumersView = {
  modelId: string;
  fieldId: string;
  apiKey: string;
  consumers: Array<{
    /** The site the reads were made on. */
    site: { id: string; key: string };
    principalKey: string;
    label: string | null;
    reads: number;
    lastReadAt: Date | null;
    selection: 'explicit' | 'implicit';
  }>;
  /** Readers on sites the viewer does not see in detail, as totals; null when the viewer sees every site. */
  otherSites: { consumers: number; reads: number } | null;
};

export type ChangeSetReview = {
  changeSet: ChangeSetView;
  entries: ReviewEntryItem[];
  schema: ReviewSchemaItem[];
  notRestorable: NotRestorable[];
  consumers: FieldConsumersView[];
  usageDays: number;
  /**
   * Readers on older schema versions and what they see once the set ships (plan schema-lenses); null for a
   * shipped set, whose change is no longer a proposal.
   */
  olderClients: OlderClientsReview | null;
  checks: { breaking: boolean; destructive: boolean; blocking: Issue[]; warnings: Issue[] };
  notices: string[];
};

const NO_COMPONENTS: ComponentLookup = () => undefined;

/**
 * Whether a field holds the same content on both sides. Item IDs (plan item-ids) are not content: an item that
 * only gained its persisted ID (stored before IDs existed on one side) is unchanged, so they are left out of
 * the comparison. The values reported keep them.
 */
const sameValue = (field: FieldDefinition, a: unknown, b: unknown, componentOf: ComponentLookup) =>
  JSON.stringify(valueWithoutItemIds(field, a ?? null, componentOf)) ===
  JSON.stringify(valueWithoutItemIds(field, b ?? null, componentOf));

/** `componentOf`: the model's components, so item IDs inside nested components are left out too. */
export const fieldDiff = (
  fields: readonly FieldDefinition[],
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  componentOf: ComponentLookup = NO_COMPONENTS,
) =>
  fields.flatMap((field) => {
    const old = before?.[field.id] ?? null;
    const next = after?.[field.id] ?? null;
    return sameValue(field, old, next, componentOf) ? [] : [{ field, before: old, after: next }];
  });

type RawFieldDiff = ReturnType<typeof fieldDiff>[number];
export type RawEntryReview = Omit<ReviewEntryItem, 'fields'> & { fields: RawFieldDiff[] };

export const withSummaries = (entry: RawEntryReview, lookups: SummaryLookups): ReviewEntryItem => ({
  ...entry,
  fields: entry.fields.map(({ field, before, after }) => ({
    fieldId: field.id,
    apiKey: field.apiKey,
    label: field.label,
    type: field.type,
    before,
    after,
    summary: { before: summarizeValue(field, before, lookups), after: summarizeValue(field, after, lookups) },
  })),
});

/**
 * The fields of one entry the actor may read: none without read access, none when a row condition leaves the
 * entry out (an entry not here yet passes none), else the mask for that entry (`./entryReadAccess.ts`).
 */
export const readableFields = (
  context: ChangeSetServiceContext,
  model: ContentModel | undefined,
  modelId: string,
  entry: EntryOwnership | null,
): Promise<readonly FieldDefinition[]> => createReadableFieldsOf(context)(model, modelId, entry);

/** Fields whose breaking changes affect readers, with who read them recently. */
export const consumersFor = async (context: ChangeSetServiceContext, plans: readonly DraftPlan[]) => {
  const affected = plans.flatMap((planned) =>
    (planned.plan?.changes ?? []).flatMap((change) => {
      const fieldId = (change as { fieldId?: string }).fieldId;
      const field = planned.before?.fields.find((candidate) => candidate.id === fieldId);
      return change.breaking && fieldId && field
        ? [{ modelId: planned.draft.definition_id, fieldId, apiKey: field.apiKey }]
        : [];
    }),
  );
  const unique = [...new Map(affected.map((entry) => [entry.fieldId, entry])).values()];
  if (unique.length === 0) {
    return [];
  }
  const usage = await consumersOf(
    unique.map((entry) => entry.fieldId),
    REVIEW_USAGE_DAYS,
    {
      siteId: context.site.id,
      network: seesEverySite(context.actor),
      siteFieldIds: new Set(
        unique
          .filter((entry) => context.snapshot.scopeOf(entry.modelId) === context.site.id)
          .map((entry) => entry.fieldId),
      ),
    },
  );
  return unique.map((entry): FieldConsumersView => {
    const found = usage.find((row) => row.fieldId === entry.fieldId);
    return {
      ...entry,
      otherSites: found?.otherSites ?? null,
      consumers: (found?.principals ?? []).map((principal) => ({
        site: principal.site,
        principalKey: principal.principalKey,
        label: principal.tokenName ?? null,
        reads: principal.reads,
        lastReadAt: principal.lastReadAt,
        selection: principal.selection,
      })),
    };
  });
};

/** A restore set's entries that could not be restored (stored when the set was created). */
export const notRestorableOf = (row: Pick<ChangeSetRow, 'restore_report'>): NotRestorable[] =>
  Array.isArray(row.restore_report) ? (row.restore_report as unknown as NotRestorable[]) : [];
