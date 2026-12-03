import { REVIEW_USAGE_DAYS } from '../constants/publishing.js';
import type { EntryOwnership } from '../content/compiler/policy.js';
import { componentLookupOf } from '../content/itemIds.js';
import { resolveModelById, type ContentModel } from '../content/model.js';
import { readPromotionItem } from '../content/promotion/format.js';
import { createsEntryAtShip, itemEntryIdOf, overwritesHere } from '../content/promotion/items.js';
import { dropForeignTypedValues } from '../content/revisionData.js';
import { buildValidator } from '../content/validator/index.js';
import * as changeSetItemsRepository from '../repositories/changeSetItems.js';
import type { ChangeSetItemRow, EntryHeadRow } from '../repositories/changeSetItems.js';
import * as contentRevisionsRepository from '../repositories/contentRevisions.js';
import * as entriesRepository from '../repositories/entries.js';
import * as schemaDraftsRepository from '../repositories/schemaDrafts.js';
import { computeImpact } from '../schema/planner/impact.js';
import type { SchemaSnapshot } from '../schema/snapshot.js';
import { planDrafts, type DraftPlan } from './changeSetPlanning.js';
import {
  olderClientsOf,
  olderClientsEffectsOf,
  proposedSnapshotWith,
} from './changeSetReviewOlderClients.js';
import {
  consumersFor,
  fieldDiff,
  notRestorableOf,
  withSummaries,
  type ChangeSetReview,
  type Issue,
  type RawEntryReview,
  type ReviewEntryItem,
  type ReviewSchemaItem,
} from './changeSetReviewParts.js';
import type { ChangeSetServiceContext } from './changeSets.js';
import { getShippedReview } from './changeSetShippedReview.js';
import {
  categoryOfKind,
  findChangeSet,
  loadChangeSetView,
  operationOf,
  readableTitleOf,
} from './changeSetViews.js';
import { createReadableFieldsOf, type ReadableFieldsOf } from './entryReadAccess.js';
import { loadSummaryLookups } from './reviewSummary.js';

export type {
  ChangeSetReview,
  FieldConsumersView,
  ReviewEntryItem,
  ReviewSchemaItem,
} from './changeSetReviewParts.js';

/**
 * The pull-request-shaped review of a change set (developer-face plan §2, §5): per entry item the field-level
 * diff of what goes live against what is live now, validated against the schema the set ships with; per
 * schema item the planner's classification, prerequisites and impact; the readers of fields its breaking
 * changes affect (usage, feature 2); and the checks that would make `ship` refuse.
 */

/** Entry content cannot use fields that only the set's drafts add (v1): they are written after shipping. */
export const NOTICE_NEW_FIELDS_AFTER_SHIP = 'NEW_FIELDS_AFTER_SHIP';
/** Some entries' values are converted (or backfilled) when the set ships; the diff shows them unconverted. */
export const NOTICE_CONVERTED_ON_SHIP = 'CONVERTED_ON_SHIP';

/** The schema the set ships with: the active schema with every valid draft applied. */
const proposedSnapshotOf = (snapshot: SchemaSnapshot, plans: readonly DraftPlan[]): SchemaSnapshot =>
  proposedSnapshotWith(
    snapshot,
    plans
      .filter((planned) => planned.issues.length === 0)
      .map((planned) => ({
        id: planned.draft.definition_id,
        definition: planned.after,
        version: (planned.activeVersion ?? 0) + 1,
        // A new definition belongs to the set's site unless its draft creates a shared one.
        siteId: planned.draft.shared ? null : snapshot.siteId,
        revisionId: planned.draft.id,
      })),
  );

/** Models whose stored values the set converts or backfills (their drafts are checked after conversion). */
const convertedModelIds = (plans: readonly DraftPlan[]): Set<string> =>
  new Set(
    plans.flatMap((planned) =>
      (planned.plan?.prerequisites ?? []).flatMap((step) =>
        step.kind === 'convert' || step.kind === 'backfill'
          ? step.locations.map((location) => location.modelId)
          : [],
      ),
    ),
  );

const liveStateOf = (draft: EntryHeadRow | undefined, published: EntryHeadRow | undefined) => {
  if (!draft && !published) {
    return 'missing' as const;
  }
  if (!published) {
    return 'unpublished' as const;
  }
  return draft && (draft.revision_id !== published.revision_id || draft.autosaved_at)
    ? 'modified'
    : 'published';
};

type EntryReviewContext = {
  context: ChangeSetServiceContext;
  proposed: SchemaSnapshot;
  converted: ReadonlySet<string>;
  heads: readonly EntryHeadRow[];
  /** The entries' ownership, for the reader's row conditions (an entry the ship creates is not here). */
  owners: ReadonlyMap<string, EntryOwnership>;
  readableFieldsOf: ReadableFieldsOf;
};

/**
 * What an item publishes: its source revision (restore; values saved under an earlier field type are left out,
 * as publishing it leaves them out), a pulled item's data (the same way), the draft, or nothing (unpublish).
 */
const afterOf = async (
  review: EntryReviewContext,
  item: ChangeSetItemRow,
  draft: EntryHeadRow | undefined,
  model: ContentModel | undefined,
) => {
  if (item.action === 'unpublish') {
    return null;
  }
  if (item.promotion !== null) {
    const { data } = readPromotionItem(item.promotion);
    return data && model ? dropForeignTypedValues(model, data).data : data;
  }
  if (item.source_revision_id) {
    const revision = await contentRevisionsRepository.findById(item.source_revision_id, review.context.db);
    return revision && model ? dropForeignTypedValues(model, revision.data).data : (revision?.data ?? null);
  }
  return draft?.data ?? null;
};

const reviewEntry = async (review: EntryReviewContext, item: ChangeSetItemRow): Promise<RawEntryReview> => {
  const { context, proposed, converted } = review;
  const modelId = item.model_id ?? '';
  const heads = review.heads.filter((head) => head.entry_id === item.entry_id);
  const draft = heads.find((head) => head.state === 'draft' && head.locale === item.locale);
  const published = heads.find((head) => head.state === 'published' && head.locale === item.locale);
  const model = resolveModelById(proposed, modelId) ?? resolveModelById(context.snapshot, modelId);
  const readable = await review.readableFieldsOf(
    model,
    modelId,
    review.owners.get(item.entry_id ?? '') ?? null,
  );
  const after = await afterOf(review, item, draft, model);
  const before = published?.data ?? null;
  const pulled = item.promotion !== null;
  // An entry a pull created has no heads yet: its title comes from what the item publishes.
  const titled =
    heads.length === 0 && after ? [{ locale: item.locale ?? '', state: 'draft', data: after }] : heads;
  const issues: Issue[] = [];
  if (item.action === 'publish' && model && after && !converted.has(modelId)) {
    issues.push(
      ...buildValidator(proposed, model)
        .validate(after)
        .issues.map((issue) => ({ path: issue.path, code: issue.code, message: issue.message })),
    );
  }
  if (item.action === 'publish' && !after) {
    issues.push({
      path: '',
      code: 'ENTRY_LOCALE_NOT_FOUND',
      message: 'There is nothing to publish in this locale',
    });
  }
  return {
    itemId: item.id,
    entryId: itemEntryIdOf(item),
    modelId,
    modelKey: model?.definition.apiKey ?? null,
    // A model the set creates is only in the proposed view.
    title: readableTitleOf(
      context.snapshot.byId.has(modelId) ? context.snapshot : proposed,
      modelId,
      titled,
      item.locale ?? '',
      readable,
    ),
    locale: item.locale ?? '',
    action: item.action as 'publish' | 'unpublish',
    sourceRevisionId: item.source_revision_id,
    draftVersion:
      item.action === 'publish' && !item.source_revision_id && !pulled ? (draft?.version ?? null) : null,
    pulled,
    newEntry: createsEntryAtShip(item),
    overwrites: overwritesHere(item),
    liveState: liveStateOf(draft, published),
    fields: fieldDiff(readable, before, after, componentLookupOf(model?.components ?? new Map())),
    issues,
  };
};

const reviewSchema = async (
  context: ChangeSetServiceContext,
  changeSetId: string,
  plans: readonly DraftPlan[],
  items: readonly ChangeSetItemRow[],
): Promise<ReviewSchemaItem[]> => {
  const others = await schemaDraftsRepository.findOtherActiveSets(
    plans.map((planned) => planned.draft.definition_id),
    changeSetId,
    context.db,
  );
  return Promise.all(
    plans.map(async (planned) => ({
      itemId: items.find((item) => item.schema_draft_id === planned.draft.id)?.id ?? '',
      draftId: planned.draft.id,
      definitionId: planned.draft.definition_id,
      category: categoryOfKind(planned.draft.kind),
      apiKey: planned.draft.api_key,
      operation: operationOf(planned.draft),
      baseVersion: planned.draft.base_version,
      activeVersion: planned.activeVersion,
      stale: planned.stale,
      plan: planned.plan,
      olderClientsEffects: olderClientsEffectsOf(planned.plan?.changes),
      impact: planned.plan ? await computeImpact(planned.plan, context.ports) : null,
      affectedEntriesBySite: planned.plan
        ? await changeSetItemsRepository
            .countEntriesBySite(planned.plan.affectedModelIds, context.db)
            .then((rows) =>
              rows.map((row) => ({ site: { id: row.id, key: row.key }, entries: Number(row.entries) })),
            )
        : [],
      issues: planned.issues.map(({ path, code, message }) => ({ path, code, message })),
      alsoChangedIn: others
        .filter((other) => other.definition_id === planned.draft.definition_id)
        .map((other) => ({ id: other.id, title: other.title })),
      beforeRevisionId: null,
    })),
  );
};

const checksOf = (
  entries: readonly ReviewEntryItem[],
  schema: readonly ReviewSchemaItem[],
  plans: readonly DraftPlan[],
) => {
  const blocking: Issue[] = [
    ...schema
      .filter((item) => item.stale)
      .map((item) => ({
        path: `/schema/${item.apiKey}`,
        code: 'SCHEMA_VERSION_CONFLICT',
        message: `The draft of "${item.apiKey}" is based on version ${item.baseVersion ?? 'none'}; ${item.activeVersion ?? 'no version'} is active now`,
      })),
    ...schema.flatMap((item) =>
      item.issues.map((issue) => ({ ...issue, path: `/schema/${item.apiKey}${issue.path}` })),
    ),
    ...entries.flatMap((entry) =>
      entry.issues.map((issue) => ({ ...issue, path: `/entries/${entry.itemId}${issue.path}` })),
    ),
  ];
  const warnings: Issue[] = schema
    .filter((item) => item.alsoChangedIn.length > 0)
    .map((item) => ({
      path: `/schema/${item.apiKey}`,
      code: 'ALSO_CHANGED_IN_OTHER_SET',
      message: `"${item.apiKey}" is also changed in ${item.alsoChangedIn.map((other) => `"${other.title}"`).join(', ')}`,
    }));
  return {
    breaking: plans.some((planned) => planned.plan?.summary.breaking ?? false),
    destructive: plans.some((planned) => planned.plan?.summary.destructive ?? false),
    blocking,
    warnings,
  };
};

export const getChangeSetReview = async (
  context: ChangeSetServiceContext,
  id: string,
): Promise<ChangeSetReview> => {
  const row = await findChangeSet(context, id);
  const changeSet = await loadChangeSetView(context, id);
  const items = await changeSetItemsRepository.listForSet(id, context.db);
  if (row.status === 'shipped') {
    return getShippedReview(context, { row, changeSet, items });
  }
  const plans = await planDrafts(context, await schemaDraftsRepository.listForSet(id, context.db));
  const entryItems = items.filter((item) => item.kind === 'entry');
  const entryIds = [...new Set(entryItems.flatMap((item) => (item.entry_id ? [item.entry_id] : [])))];
  const review: EntryReviewContext = {
    context,
    proposed: proposedSnapshotOf(context.snapshot, plans),
    converted: convertedModelIds(plans),
    heads: await changeSetItemsRepository.findHeadsForEntries(entryIds, context.db),
    owners: new Map(
      (await entriesRepository.findByIds(entryIds, context.db)).map((entry) => [entry.id, entry]),
    ),
    readableFieldsOf: createReadableFieldsOf(context),
  };
  const raw: RawEntryReview[] = [];
  for (const item of entryItems) {
    raw.push(await reviewEntry(review, item));
  }
  const lookupsFor = await loadSummaryLookups(
    context,
    [review.proposed, context.snapshot],
    raw.flatMap((entry) =>
      entry.fields.map(({ field, before, after }) => ({ field, values: [before, after] })),
    ),
  );
  const entries = raw.map((entry) => withSummaries(entry, lookupsFor(entry.locale)));
  const schema = await reviewSchema(context, id, plans, items);
  const notices = [
    ...(plans.length > 0 && entryItems.length > 0 ? [NOTICE_NEW_FIELDS_AFTER_SHIP] : []),
    ...(entryItems.some((item) => review.converted.has(item.model_id ?? ''))
      ? [NOTICE_CONVERTED_ON_SHIP]
      : []),
  ];
  return {
    changeSet,
    entries,
    schema,
    notRestorable: notRestorableOf(row),
    consumers: await consumersFor(context, plans),
    usageDays: REVIEW_USAGE_DAYS,
    olderClients: await olderClientsOf({
      db: context.db,
      permissions: context.permissions,
      actor: context.actor,
      current: context.snapshot,
      proposed: review.proposed,
      definitionIds: plans
        .filter((planned) => planned.plan !== null)
        .map((planned) => planned.draft.definition_id),
      siteId: context.site.id,
    }),
    checks: checksOf(entries, schema, plans),
    notices,
  };
};
