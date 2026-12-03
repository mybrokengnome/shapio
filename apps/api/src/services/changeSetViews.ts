import {
  categoryOfKind,
  effectiveTitleField,
  type DefinitionCategory,
  type FieldDefinition,
} from '@shapio/schema';
import { resolveModelById } from '../content/model.js';
import {
  readPromotedFrom,
  readPromotionItem,
  readStagedMedia,
  type PromotedFrom,
} from '../content/promotion/format.js';
import { createsEntryAtShip, itemEntryIdOf } from '../content/promotion/items.js';
import { stagedBytesOf } from '../content/promotion/stagedMedia.js';
import type { Database } from '../db/index.js';
import { AppError } from '../helpers/appError.js';
import type { PermissionEvaluator, Principal } from '../permissions/types.js';
import * as changeSetItemsRepository from '../repositories/changeSetItems.js';
import type { ChangeSetItemRow, EntryHeadRow } from '../repositories/changeSetItems.js';
import * as changeSetsRepository from '../repositories/changeSets.js';
import type { ChangeSetRow } from '../repositories/changeSets.js';
import * as entriesRepository from '../repositories/entries.js';
import * as publicationSnapshotsRepository from '../repositories/publicationSnapshots.js';
import * as schemaChangeJobsRepository from '../repositories/schemaChangeJobs.js';
import * as schemaDraftsRepository from '../repositories/schemaDrafts.js';
import type { SchemaDraftRow } from '../repositories/schemaDrafts.js';
import type { ChangeResult } from '../schema/planner/gaps.js';
import type { SchemaSnapshot } from '../schema/snapshot.js';
import type { SiteRef } from './actorContext.js';
import { actorOfIds, type ChangeSetActorView } from './changeSetActors.js';
import {
  loadApprovalView,
  type ChangeSetApprovalSummaryView,
  type ChangeSetApprovalView,
} from './changeSetApprovalViews.js';
import { createReadableFieldsOf } from './entryReadAccess.js';

/**
 * Change set views (the shapes in routes/admin/changeSets/schemas.ts) and the errors every change-set
 * service shares.
 */
export type { ChangeSetActorView };

export type ChangeSetErrorView = { code: string; message: string; itemId: string | null; details?: unknown };

export type EntryItemView = {
  id: string;
  kind: 'entry';
  position: number;
  entryId: string;
  modelId: string;
  modelKey: string | null;
  title: string | null;
  locale: string;
  action: 'publish' | 'unpublish';
  sourceRevisionId: string | null;
  status: 'pending' | 'done' | 'failed';
  error: string | null;
  /**
   * A pulled item whose entry does not exist here yet: the ship creates it (with `entryId`). Until then
   * there is no entry to open; the title comes from what the item publishes.
   */
  newEntry: boolean;
};

export type SchemaOperation = 'create' | 'update' | 'delete';

export type SchemaItemView = {
  id: string;
  kind: 'schema';
  position: number;
  draftId: string;
  definitionId: string;
  category: DefinitionCategory;
  apiKey: string;
  operation: SchemaOperation;
  baseVersion: number | null;
  draftVersion: number;
  status: 'pending' | 'done' | 'failed';
  error: string | null;
  /** After shipping: what the change left to do (entries without a value for a field it made required). */
  outcome: ChangeResult | null;
};

export type ChangeSetSummaryView = {
  id: string;
  title: string;
  description: string;
  status: changeSetsRepository.ChangeSetStatus;
  shipPhase: 'preparing' | 'activating' | null;
  source: 'manual' | 'release' | 'restore' | 'builder' | 'assist';
  restoreOfSnapshot: number | null;
  scheduledFor: Date | null;
  deploymentConnectionId: string | null;
  deploymentRunId: string | null;
  shippedAt: Date | null;
  shippedSnapshot: number | null;
  schemaVersionAfter: number | null;
  error: ChangeSetErrorView | null;
  entryItemCount: number;
  schemaItemCount: number;
  createdBy: ChangeSetActorView;
  createdAt: Date;
  updatedAt: Date;
  version: number;
  approval: ChangeSetApprovalSummaryView;
  /**
   * Where a pulled set came from: its origin and every hop since, oldest first; the direct upstream's hop (the
   * last of `via`, or the origin) names the environment it was pulled through. Null for a set made here.
   */
  promotedFrom: PromotedFrom | null;
  /** Bytes of the media files a pulled set keeps staged until it ships or is discarded; null when it keeps none. */
  stagedMediaBytes: number | null;
};

export type ChangeSetView = Omit<ChangeSetSummaryView, 'approval'> & {
  approval: ChangeSetApprovalView;
  items: Array<EntryItemView | SchemaItemView>;
  /** Who shipped the set (the snapshot ledger's actor); null until it ships. */
  shippedBy: ChangeSetActorView | null;
};

export const changeSetNotFound = (id: string) =>
  new AppError(404, 'CHANGE_SET_NOT_FOUND', `No change set ${id}`, { id });

export const changeSetLocked = (status: string) =>
  new AppError(409, 'CHANGE_SET_LOCKED', `A ${status} change set cannot change`, { status });

export const changeSetVersionConflict = (expected: number, current: number) =>
  new AppError(409, 'VERSION_CONFLICT', 'The change set changed since you loaded it. Reload and try again.', {
    expectedVersion: expected,
    currentVersion: current,
  });

/** Sets whose items and drafts can still change. */
export const EDITABLE_STATUSES: ReadonlySet<string> = new Set(['open', 'scheduled', 'failed']);

const toNumber = (value: string | null): number | null => (value === null ? null : Number(value));

/** Model, component or interface, by stored kind (one rule, in `@shapio/schema`). */
export { categoryOfKind };

export const operationOf = (draft: Pick<SchemaDraftRow, 'base_version' | 'definition'>): SchemaOperation => {
  if (draft.definition === null) {
    return 'delete';
  }
  return draft.base_version === null ? 'create' : 'update';
};

const actorOf = (
  row: Pick<ChangeSetRow, 'created_by' | 'created_by_token'>,
  names: ReadonlyMap<string, string>,
): ChangeSetActorView => actorOfIds(row.created_by, row.created_by_token, names);

const errorOf = (value: unknown): ChangeSetErrorView | null => {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const raw = value as Partial<ChangeSetErrorView>;
  return {
    code: raw.code ?? 'SHIP_FAILED',
    message: raw.message ?? 'The change set failed to ship',
    itemId: raw.itemId ?? null,
    ...(raw.details !== undefined ? { details: raw.details } : {}),
  };
};

export const toSummary = (
  row: ChangeSetRow,
  counts: { entries: number; schema: number },
  names: ReadonlyMap<string, string>,
  approval: ChangeSetApprovalSummaryView,
): ChangeSetSummaryView => ({
  id: row.id,
  title: row.title,
  description: row.description,
  status: row.status as ChangeSetSummaryView['status'],
  shipPhase: row.ship_phase as ChangeSetSummaryView['shipPhase'],
  source: row.source as ChangeSetSummaryView['source'],
  restoreOfSnapshot: toNumber(row.restore_of_seq),
  scheduledFor: row.scheduled_for,
  deploymentConnectionId: row.deployment_connection_id,
  deploymentRunId: row.deployment_run_id,
  shippedAt: row.shipped_at,
  shippedSnapshot: toNumber(row.shipped_seq),
  schemaVersionAfter: row.schema_version_after,
  error: errorOf(row.error),
  entryItemCount: counts.entries,
  schemaItemCount: counts.schema,
  createdBy: actorOf(row, names),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  version: row.version,
  approval,
  promotedFrom: row.promoted_from === null ? null : readPromotedFrom(row.promoted_from),
  stagedMediaBytes: row.promotion_media === null ? null : stagedBytesOf(readStagedMedia(row.promotion_media)),
});

type NamedRow = Pick<ChangeSetRow, 'created_by' | 'created_by_token'> &
  Partial<Pick<ChangeSetRow, 'approval_requested_by' | 'approval_requested_by_token'>>;

const presentIds = (values: ReadonlyArray<string | null | undefined>) => [
  ...new Set(values.flatMap((value) => (value ? [value] : []))),
];

/** Names of everyone a page of sets names: creators and approval actors. */
export const actorNamesFor = (database: Database, rows: readonly NamedRow[]) =>
  changeSetsRepository.findActorNames(
    {
      adminIds: presentIds(rows.flatMap((row) => [row.created_by, row.approval_requested_by])),
      tokenIds: presentIds(rows.flatMap((row) => [row.created_by_token, row.approval_requested_by_token])),
    },
    database,
  );

/** The entry's title (the model's title field, draft first, then published); null without one. */
export const titleOf = (
  snapshot: SchemaSnapshot,
  modelId: string,
  heads: ReadonlyArray<Pick<EntryHeadRow, 'locale' | 'state' | 'data'>>,
  locale: string,
): string | null => {
  // Effective fields: a kind's title may be inherited (plan polymorphic-types).
  const definition = snapshot.resolve(modelId);
  const field = definition ? effectiveTitleField(definition) : undefined;
  if (!field) {
    return null;
  }
  // This locale's draft, its published head, then other locales.
  const rank = (head: Pick<EntryHeadRow, 'locale' | 'state'>) =>
    (head.locale === locale ? 0 : 2) + (head.state === 'draft' ? 0 : 1);
  const ordered = [...heads].sort((a, b) => rank(a) - rank(b));
  for (const head of ordered) {
    const value = (head.data as Record<string, unknown>)[field.id];
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
    if (typeof value === 'number') {
      return String(value);
    }
  }
  return null;
};

/**
 * The entry's title when the reader may read its title field on that entry (`fields`, from
 * `./entryReadAccess.ts`); null otherwise (security review H3, correctness review 9).
 */
export const readableTitleOf = (
  snapshot: SchemaSnapshot,
  modelId: string,
  heads: ReadonlyArray<Pick<EntryHeadRow, 'locale' | 'state' | 'data'>>,
  locale: string,
  fields: ReadonlyArray<{ id: string }>,
): string | null => {
  const definition = snapshot.resolve(modelId);
  const field = definition ? effectiveTitleField(definition) : undefined;
  if (!field || !fields.some((readable) => readable.id === field.id)) {
    return null;
  }
  return titleOf(snapshot, modelId, heads, locale);
};

/** The heads an item's title is read from: the entry's, or what a pulled item publishes for one not here yet. */
const titleHeadsOf = (item: ChangeSetItemRow, heads: readonly EntryHeadRow[]) => {
  if (!createsEntryAtShip(item)) {
    return heads.filter((head) => head.entry_id === item.entry_id);
  }
  const { data } = readPromotionItem(item.promotion);
  return data ? [{ locale: item.locale ?? '', state: 'draft', data }] : [];
};

const toEntryItem = (
  snapshot: SchemaSnapshot,
  item: ChangeSetItemRow,
  heads: readonly EntryHeadRow[],
  draftKeys: ReadonlyMap<string, string>,
  readable: ReadonlyArray<{ id: string }>,
): EntryItemView => ({
  id: item.id,
  kind: 'entry',
  position: item.position,
  entryId: itemEntryIdOf(item),
  modelId: item.model_id ?? '',
  // A model the set itself creates is not active yet: its API ID comes from the set's draft.
  modelKey:
    snapshot.byId.get(item.model_id ?? '')?.definition.apiKey ?? draftKeys.get(item.model_id ?? '') ?? null,
  title: readableTitleOf(
    snapshot,
    item.model_id ?? '',
    titleHeadsOf(item, heads),
    item.locale ?? '',
    readable,
  ),
  locale: item.locale ?? '',
  action: item.action as EntryItemView['action'],
  sourceRevisionId: item.source_revision_id,
  status: item.status as EntryItemView['status'],
  error: item.error,
  newEntry: createsEntryAtShip(item),
});

const toSchemaItem = (
  item: ChangeSetItemRow,
  draft: SchemaDraftRow,
  outcome: ChangeResult | undefined,
): SchemaItemView => ({
  id: item.id,
  kind: 'schema',
  position: item.position,
  draftId: draft.id,
  definitionId: draft.definition_id,
  category: categoryOfKind(draft.kind),
  apiKey: draft.api_key,
  operation: operationOf(draft),
  baseVersion: draft.base_version,
  draftVersion: draft.version,
  status: item.status as SchemaItemView['status'],
  error: item.error,
  outcome: outcome ?? null,
});

/** The site-scoped part of a service context a set is read with. */
export type ChangeSetReadContext = {
  db: Database;
  snapshot: SchemaSnapshot;
  site: SiteRef;
  /** The caller (the approval block says whether they may sign off). */
  actor: Principal;
  permissions: PermissionEvaluator;
};

/** One set of the context's site; another site's set is not found (sites plan §H). */
export const findChangeSet = async (context: ChangeSetReadContext, id: string): Promise<ChangeSetRow> => {
  const row = await changeSetsRepository.findOnSite(context.site.id, id, context.db);
  if (!row) {
    throw changeSetNotFound(id);
  }
  return row;
};

/** The fields the reader may read on each entry item's entry, by item ID (titles show only through them). */
const readableFieldsOfItems = async (
  context: ChangeSetReadContext,
  items: readonly ChangeSetItemRow[],
  entryIds: readonly string[],
) => {
  const owners = new Map(
    (await entriesRepository.findByIds(entryIds, context.db)).map((entry) => [entry.id, entry]),
  );
  const readableFieldsOf = createReadableFieldsOf(context);
  const readable = new Map<string, readonly FieldDefinition[]>();
  for (const item of items.filter((candidate) => candidate.kind === 'entry')) {
    const modelId = item.model_id ?? '';
    readable.set(
      item.id,
      await readableFieldsOf(
        resolveModelById(context.snapshot, modelId),
        modelId,
        owners.get(item.entry_id ?? '') ?? null,
      ),
    );
  }
  return readable;
};

/** Loads a set with its items (titles from the entries' heads, schema items from their drafts). */
export const loadChangeSetView = async (
  context: ChangeSetReadContext,
  id: string,
): Promise<ChangeSetView> => {
  const { db: database, snapshot } = context;
  const row = await findChangeSet(context, id);
  const items = await changeSetItemsRepository.listForSet(id, database);
  const drafts = new Map(
    (await schemaDraftsRepository.listForSet(id, database)).map((draft) => [draft.id, draft]),
  );
  const outcomes = new Map(
    row.status === 'shipped'
      ? (await schemaChangeJobsRepository.listOutcomesForChangeSet(id, database)).map((change) => [
          change.model_id,
          change.outcome as ChangeResult,
        ])
      : [],
  );
  const entryIds = [...new Set(items.flatMap((item) => (item.entry_id ? [item.entry_id] : [])))];
  const heads = await changeSetItemsRepository.findHeadsForEntries(entryIds, database);
  const readable = await readableFieldsOfItems(context, items, entryIds);
  const draftKeys = new Map([...drafts.values()].map((draft) => [draft.definition_id, draft.api_key]));
  const views = items.flatMap((item): Array<EntryItemView | SchemaItemView> => {
    if (item.kind === 'entry') {
      return [toEntryItem(snapshot, item, heads, draftKeys, readable.get(item.id) ?? [])];
    }
    const draft = drafts.get(item.schema_draft_id ?? '');
    return draft ? [toSchemaItem(item, draft, outcomes.get(draft.definition_id))] : [];
  });
  const counts = {
    entries: views.filter((view) => view.kind === 'entry').length,
    schema: views.filter((view) => view.kind === 'schema').length,
  };
  const shipper = await shipperOf(context, row);
  const names = await actorNamesFor(database, shipper ? [row, shipper] : [row]);
  const approval = await loadApprovalView(context, row, names);
  return {
    ...toSummary(row, counts, names, approval),
    approval,
    items: views,
    shippedBy: shipper ? actorOf(shipper, names) : null,
  };
};

/** The actor of the snapshot a shipped set went live in, in the set's actor columns. */
const shipperOf = async (
  context: ChangeSetReadContext,
  row: ChangeSetRow,
): Promise<Pick<ChangeSetRow, 'created_by' | 'created_by_token'> | null> => {
  if (row.status !== 'shipped' || row.shipped_seq === null) {
    return null;
  }
  const ledger = await publicationSnapshotsRepository.findActor(
    row.site_id,
    Number(row.shipped_seq),
    context.db,
  );
  return {
    created_by: ledger?.actor_type === 'admin' ? ledger.actor_id : null,
    created_by_token: ledger?.actor_type === 'token' ? ledger.actor_id : null,
  };
};
