import type { FieldDefinition } from '@shapio/schema';
import type { ContentData } from '../../db/contentData.js';
import { AppError } from '../../helpers/appError.js';
import { safeEqual } from '../../helpers/tokens.js';
import * as promotionPullRepository from '../../repositories/promotionPull.js';
import * as transferImportRepository from '../../repositories/transferImport.js';
import type { TargetEntryRow, TargetHeadRow } from '../../repositories/transferImport.js';
import type { SchemaSnapshot } from '../../schema/snapshot.js';
import { fieldDiff } from '../../services/changeSetReviewParts.js';
import type { ChangeSetServiceContext } from '../../services/changeSets.js';
import { readableTitleOf } from '../../services/changeSetViews.js';
import { createReadableFieldsOf, type ReadableFieldsOf } from '../../services/entryReadAccess.js';
import { componentLookupOf } from '../itemIds.js';
import { resolveModelById, type ContentModel } from '../model.js';
import { validateRevisionData } from '../revisionData.js';
import { homedElsewhere, OTHER_WORKSPACE_DETAIL, SHARED_ENTRY_HOME_DETAIL } from '../transfer/classify.js';
import { findPublishedUniqueConflicts, uniqueFields, uniqueKeysOf } from '../unique.js';
import { buildValidator, type RelationReference } from '../validator/index.js';
import type { ContentIssue } from '../validator/issues.js';
import { findTargetIssues } from '../write/references.js';
import type {
  PromotionEntryLocale,
  PromotionEntryRecord,
  PromotionItem,
  PromotionOverwrite,
} from './format.js';
import { isEntryOverwrite, readPromotionItem } from './format.js';
import { promotionContentHash, promotionPin, promotionStateHash } from './hash.js';
import { assertPulledItemIds } from './items.js';

/**
 * The entries part of a pull's plan (plan promotion §7). Each (entry, locale) of the bundle is matched by
 * stable ID (a singleton by its model: this workspace's one, whatever its ID), checked against its workspace
 * and model, and guarded: this instance's published content now must hash to what the upstream had published
 * before the set shipped (or to the hash an overwrite chose). Data is validated under the schema the set will
 * form, its item IDs, relation and media targets and unique values checked here. Field diffs pass through the
 * puller's read mask. An entry that does not exist here is created when the set ships, so another set that
 * has not shipped and would create the same entry is a conflict. Shared entries (plan shared-content D9) are
 * published and unpublished in their home workspace only: an item of a type homed in another workspace here is
 * `homeElsewhere`, and a link to a shared entry is valid when the entry exists in its home on this instance.
 */
export type EntryConflictReason =
  | 'homeElsewhere'
  | 'changedOnTarget'
  | 'missingOnTarget'
  | 'otherWorkspace'
  | 'otherModel'
  | 'deletedOnTarget'
  | 'missingTarget'
  | 'invalidOnTarget'
  | 'uniqueTaken'
  | 'localeMissing'
  | 'invalidItemIds'
  | 'pendingInOtherSet';

export type EntryPlanItem = {
  /** The entry here (a singleton's may differ from the upstream's). */
  entryId: string;
  upstreamEntryId: string;
  modelId: string;
  modelApiKey: string | null;
  /**
   * The entry's title under the schema the set forms (the review's rule); null when it has none, the puller
   * may not read the title field, or the entry belongs to another workspace.
   */
  title: string | null;
  /** The locale here (a non-localized model's entry head locale, or the default for a new entry). */
  locale: string;
  upstreamLocale: string;
  action: 'publish' | 'unpublish';
  /** `unchanged`: an unpublish of an entry that does not exist here, or was deleted here (nothing to do). */
  status: 'added' | 'updated' | 'unchanged' | 'conflict';
  reason: EntryConflictReason | null;
  detail: string | null;
  /**
   * The opaque pin of this instance's published content now (`promotionPin`): what an overwrite choice sends
   * back. Never a content hash, which a reader could test guesses of fields they may not read against.
   */
  targetPin: string;
  /** The request chose to overwrite this instance's content (the state pinned is what the ship then expects). */
  overwrite: boolean;
  /** The draft here holds other changes and will stay a draft when the set ships. */
  draftKept: boolean;
  fields: Array<{ fieldId: string; apiKey: string; label: string; before: unknown; after: unknown }>;
};

/** What the creating step writes for one planned item. */
export type EntryWrite = {
  entryId: string;
  modelId: string;
  locale: string;
  action: 'publish' | 'unpublish';
  promotion: Omit<PromotionItem, 'pulledBy'>;
  /** No entry here yet: the ship creates it. */
  isNew: boolean;
};

export type EntriesInput = {
  entries: readonly PromotionEntryRecord[];
  proposed: SchemaSnapshot;
  overwrite: readonly PromotionOverwrite[];
  /** Assets the bundle brings (media references to them are not missing). */
  bundleAssetIds: ReadonlySet<string>;
  /** This pull's promotion key: a set holding it is this pull's own (a retried job), not another set. */
  promotionKey: string;
  /** The key pins are made with (`promotionPinKey`). */
  pinKey: Buffer;
};

type TargetState = {
  entries: Map<string, TargetEntryRow>;
  heads: Map<string, TargetHeadRow[]>;
  singletons: Map<string, string>;
  /** Entries other sets that have not shipped will create, with the set (and its workspace) that creates each. */
  pending: Map<string, { title: string; siteId: string }>;
};

/** Entries sets that have not shipped create at ship, by entry ID. */
const loadPending = async (context: ChangeSetServiceContext, promotionKey: string) => {
  const pending = new Map<string, { title: string; siteId: string }>();
  for (const row of await promotionPullRepository.listPendingNewEntryItems(context.db)) {
    if (row.site_id === context.site.id && row.promotion_key === promotionKey) {
      continue;
    }
    const entryId = row.promotion ? readPromotionItem(row.promotion).newEntryId : undefined;
    if (entryId) {
      pending.set(entryId, { title: row.title, siteId: row.site_id });
    }
  }
  return pending;
};

const loadTargets = async (
  context: ChangeSetServiceContext,
  entries: readonly PromotionEntryRecord[],
  promotionKey: string,
): Promise<TargetState> => {
  const singletons = new Map<string, string>();
  for (const record of entries.filter((entry) => entry.singleton)) {
    const [found] = await transferImportRepository.listLiveEntryIds(
      context.site.id,
      [record.modelId],
      null,
      1,
      context.db,
    );
    if (found) {
      singletons.set(record.modelId, found.id);
    }
  }
  const ids = entries.map((entry) => singletons.get(entry.modelId) ?? entry.id);
  const rows = await transferImportRepository.findEntries(ids, context.db);
  const sameSite = rows.filter((row) => row.site_id === context.site.id).map((row) => row.id);
  const heads = new Map<string, TargetHeadRow[]>();
  for (const head of await transferImportRepository.findHeads(sameSite, context.db)) {
    heads.set(head.entry_id, [...(heads.get(head.entry_id) ?? []), head]);
  }
  const entriesById = new Map(rows.map((row) => [row.id, row]));
  const creates = ids.some((id) => !entriesById.has(id));
  return {
    entries: entriesById,
    heads,
    singletons,
    pending: creates
      ? await loadPending(context, promotionKey)
      : new Map<string, { title: string; siteId: string }>(),
  };
};

const headOf = (heads: readonly TargetHeadRow[], locale: string, state: 'draft' | 'published') =>
  heads.find((head) => head.locale === locale && head.state === state);

/** The locale an item writes here: its own for a localized model, else the entry's head locale or the default. */
const localeHere = (
  model: ContentModel | undefined,
  heads: readonly TargetHeadRow[],
  upstream: string,
  fallback: string,
) => (model && !model.definition.localized ? (heads[0]?.locale ?? fallback) : upstream);

type ItemContext = {
  context: ChangeSetServiceContext;
  input: EntriesInput;
  record: PromotionEntryRecord;
  entryId: string;
  target: TargetEntryRow | undefined;
  heads: readonly TargetHeadRow[];
  /** The model here now (what this instance's content was stored under); undefined: none. */
  activeModel: ContentModel | undefined;
  /** The model the set forms. */
  model: ContentModel | undefined;
  /** Another set that has not shipped creates this entry too (it does not exist here). */
  pending: { title: string; siteId: string } | undefined;
  readableFieldsOf: ReadableFieldsOf;
  /** Unique registry keys the bundle's items publish so far, with the entry that publishes each. */
  claimed: Map<string, string>;
};

type Verdict = { reason: EntryConflictReason; detail: string | null };

/**
 * An item of a type whose entries live in another workspace here (plan shared-content D9). Decided from the
 * model alone, before the entry is looked up, so it says nothing about the other workspace.
 */
const homeVerdict = ({ context, input, record }: ItemContext): Verdict | undefined =>
  homedElsewhere(input.proposed.homeOf, record.modelId, context.site.id)
    ? { reason: 'homeElsewhere', detail: SHARED_ENTRY_HOME_DETAIL }
    : undefined;

/** Said once when a missing link target is a shared entry: those travel with their home workspace's sets. */
const MISSING_SHARED_ENTRY_HINT =
  'shared entries are linked from their home workspace on this instance; pull the home workspace’s change set first';

/** Whether any missing relation target sits in a field that links to a type homed in another workspace. */
const missesSharedEntry = (
  issues: readonly ContentIssue[],
  references: readonly RelationReference[],
  homeOf: (modelId: string) => string | null,
  siteId: string,
) => {
  const homedPaths = new Set(
    references
      .filter((reference) =>
        (reference.targetModelIds ?? []).some((modelId) => homedElsewhere(homeOf, modelId, siteId)),
      )
      .map((reference) => reference.path),
  );
  return issues.some((issue) => issue.code === 'RELATION_TARGET_MISSING' && homedPaths.has(issue.path));
};

/** Conflicts about the entry as a whole (workspace, model, deletion). */
const entryVerdict = ({ context, record, target, model, pending }: ItemContext): Verdict | undefined => {
  if (target && target.site_id !== context.site.id) {
    return { reason: 'otherWorkspace', detail: OTHER_WORKSPACE_DETAIL };
  }
  if (!target && pending) {
    return {
      reason: 'pendingInOtherSet',
      detail:
        pending.siteId === context.site.id
          ? `the change set "${pending.title}" creates this entry too; ship or discard it first`
          : OTHER_WORKSPACE_DETAIL,
    };
  }
  if (!model) {
    return { reason: 'otherModel', detail: 'the model is not in this workspace' };
  }
  if (target && target.model_id !== record.modelId) {
    return { reason: 'otherModel', detail: null };
  }
  return target?.deleted_at ? { reason: 'deletedOnTarget', detail: DELETED_ON_TARGET_DETAIL } : undefined;
};

/**
 * A publish of an entry deleted here is refused, with no overwrite: a deleted entry keeps its ID for good (no
 * path brings it back), so the way out is upstream (correctness review 3).
 */
const DELETED_ON_TARGET_DETAIL =
  'this entry was deleted on this workspace and its ID cannot be reused; to bring it back, duplicate it on the upstream and pull a change set that publishes the copy';

/**
 * The guard: this instance's published content must be what the upstream had published before the set
 * shipped, unless the request chose to overwrite exactly the state seen now. An entry that was live upstream
 * and does not exist here is `missingOnTarget` (an overwrite creates it); any other difference is
 * `changedOnTarget`.
 */
const guardVerdict = (
  item: ItemContext,
  entry: PromotionEntryLocale,
  targetHash: string | null,
  overwrite: boolean,
): Verdict | undefined => {
  if (targetHash === entry.expectedHash || overwrite) {
    return undefined;
  }
  return item.target
    ? { reason: 'changedOnTarget', detail: null }
    : {
        reason: 'missingOnTarget',
        detail:
          'it was published on the upstream before this set, and does not exist here; overwrite creates it',
      };
};

const issueText = (issues: ReadonlyArray<{ path: string; message: string }>) =>
  issues
    .slice(0, 5)
    .map((issue) => `${issue.path || '/'} ${issue.message}`)
    .join('; ');

/** Validation, relation and media targets, and unique values of the data the item publishes. */
const dataVerdict = async (
  item: ItemContext,
  entry: PromotionEntryLocale,
  locale: string,
): Promise<Verdict | undefined> => {
  const { context, input, model } = item;
  if (entry.action === 'unpublish' || !model) {
    return undefined;
  }
  if (entry.data === null) {
    return { reason: 'invalidOnTarget', detail: 'a publish without content' };
  }
  const outcome = validateRevisionData(buildValidator(input.proposed, model), entry.data);
  if (outcome.issues.length > 0) {
    return { reason: 'invalidOnTarget', detail: issueText(outcome.issues) };
  }
  try {
    assertPulledItemIds(model, item.entryId, locale, outcome.data);
  } catch (error) {
    if (error instanceof AppError) {
      return { reason: 'invalidItemIds', detail: error.message };
    }
    throw error;
  }
  const bundleEntries = new Set(input.entries.map((record) => record.id));
  const relations = outcome.relations.map((reference) => ({
    ...reference,
    entryIds: reference.entryIds.filter((id) => !bundleEntries.has(id)),
  }));
  const targets = await findTargetIssues(
    context.db,
    // The homes of the schema the set forms: a shared entry is a valid target in its home (D8, as the ship).
    { relations, media: outcome.media, homeOf: input.proposed.homeOf },
    { siteId: context.site.id, lock: false, storedMediaIds: input.bundleAssetIds },
  );
  if (targets.length > 0) {
    const hint = missesSharedEntry(targets, relations, input.proposed.homeOf, context.site.id)
      ? `; ${MISSING_SHARED_ENTRY_HINT}`
      : '';
    return { reason: 'missingTarget', detail: `${issueText(targets)}${hint}` };
  }
  return uniqueVerdict(item, model, locale, outcome.data);
};

/**
 * Unique values: taken by another published entry of this workspace (the workspace is passed, since an entry
 * the ship creates has no row to find it from), or by another entry of the same bundle. Each value an item
 * publishes is claimed for the rest of the bundle.
 */
const uniqueVerdict = async (
  item: ItemContext,
  model: ContentModel,
  locale: string,
  data: ContentData,
): Promise<Verdict | undefined> => {
  const taken = await findPublishedUniqueConflicts(item.context.db, {
    entryId: item.entryId,
    model: model.definition,
    drafts: [{ locale, data }],
    siteId: item.context.site.id,
  });
  if (taken.length > 0) {
    return { reason: 'uniqueTaken', detail: `field ${taken[0]?.fieldId ?? ''}` };
  }
  const keys = uniqueKeysOf(model.definition, uniqueFields(model.definition), [
    { locale, state: 'published', data },
  ]);
  const shared = [...keys].find(([key]) => {
    const holder = item.claimed.get(key);
    return holder !== undefined && holder !== item.entryId;
  });
  if (shared) {
    return {
      reason: 'uniqueTaken',
      detail: `field ${shared[1].fieldId}: another entry of this change set publishes the same value`,
    };
  }
  keys.forEach((_key, name) => item.claimed.set(name, item.entryId));
  return undefined;
};

/** Whether the draft here holds changes of its own (autosaved, or other content than the published one). */
const draftKeptOf = (item: ItemContext, locale: string) => {
  const draft = headOf(item.heads, locale, 'draft');
  if (!draft || !item.activeModel) {
    return false;
  }
  const published = headOf(item.heads, locale, 'published');
  return (
    draft.autosaved_at !== null ||
    !published ||
    promotionContentHash(draft.data, item.activeModel) !==
      promotionContentHash(published.data, item.activeModel)
  );
};

const diffOf = (
  item: ItemContext,
  fields: readonly FieldDefinition[],
  published: ContentData | null,
  after: ContentData | null,
) => {
  const model = item.model ?? item.activeModel;
  return fieldDiff(fields, published, after, componentLookupOf(model?.components ?? new Map())).map(
    ({ field, before, after: next }) => ({
      fieldId: field.id,
      apiKey: field.apiKey,
      label: field.label,
      before,
      after: next,
    }),
  );
};

/**
 * The entry's title as the review will show it: read under the schema the set forms, from what the item
 * publishes (else this instance's heads), and only when the puller may read the title field on this entry.
 */
const titleOfItem = (
  item: ItemContext,
  fields: readonly FieldDefinition[],
  locale: string,
  after: ContentData | null,
): string | null => {
  const heads = after ? [{ locale, state: 'draft', data: after }] : item.heads;
  return readableTitleOf(item.input.proposed, item.record.modelId, heads, locale, fields);
};

/** Plans one (entry, locale) of the bundle. */
const planLocale = async (
  item: ItemContext,
  entry: PromotionEntryLocale,
): Promise<{ plan: EntryPlanItem; write?: EntryWrite }> => {
  const { context, input, record } = item;
  const locale = localeHere(
    item.activeModel ?? item.model,
    item.heads,
    entry.locale,
    context.snapshot.defaultLocale,
  );
  const published = headOf(item.heads, locale, 'published')?.data ?? null;
  const targetHash = item.activeModel ? promotionStateHash(published, item.activeModel) : null;
  const targetPin = promotionPin(
    input.pinKey,
    { siteId: context.site.id, kind: 'entry', id: item.entryId, locale },
    targetHash,
  );
  const chosen = input.overwrite.find(
    (candidate) =>
      isEntryOverwrite(candidate) && candidate.entryId === item.entryId && candidate.locale === locale,
  );
  const overwrite =
    chosen !== undefined && safeEqual(chosen.targetPin, targetPin) && targetHash !== entry.expectedHash;
  const localeMissing =
    item.model?.definition.localized && !context.snapshot.locales.some((known) => known.code === entry.locale)
      ? ({ reason: 'localeMissing', detail: `the locale ${entry.locale} does not exist here` } as const)
      : undefined;
  const guard = guardVerdict(item, entry, targetHash, overwrite);
  // An unpublish of an entry that does not exist here (or was deleted here, in this workspace) has nothing to
  // take offline; a shared entry's item is refused whatever exists here (its answer depends on the model only).
  const home = homeVerdict(item);
  const gone = !item.target || (item.target.site_id === context.site.id && item.target.deleted_at !== null);
  const nothingToDo = !home && gone && entry.action === 'unpublish';
  const verdict =
    home ??
    (nothingToDo
      ? undefined
      : (entryVerdict(item) ?? localeMissing ?? guard ?? (await dataVerdict(item, entry, locale))));
  // Another workspace's entry shows nothing (ADR 0011); otherwise the puller's read grant on this entry here
  // (row condition included; an entry not here yet passes none) decides the fields and the title shown.
  const hidden = verdict?.reason === 'otherWorkspace';
  const fields = hidden
    ? []
    : await item.readableFieldsOf(item.model ?? item.activeModel, record.modelId, item.target ?? null);
  const plan: EntryPlanItem = {
    entryId: item.entryId,
    upstreamEntryId: record.id,
    modelId: record.modelId,
    modelApiKey: (item.model ?? item.activeModel)?.definition.apiKey ?? null,
    title: hidden ? null : titleOfItem(item, fields, locale, entry.data),
    locale,
    upstreamLocale: entry.locale,
    action: entry.action,
    status: verdict ? 'conflict' : nothingToDo ? 'unchanged' : item.target ? 'updated' : 'added',
    reason: verdict?.reason ?? null,
    detail: verdict?.detail ?? null,
    targetPin,
    overwrite,
    draftKept: draftKeptOf(item, locale),
    fields: diffOf(item, fields, published, entry.data),
  };
  if (verdict || nothingToDo) {
    return { plan };
  }
  return {
    plan,
    write: {
      entryId: item.entryId,
      modelId: record.modelId,
      locale,
      action: entry.action,
      isNew: !item.target,
      promotion: {
        data: entry.data,
        expectedHash: entry.expectedHash,
        ...(overwrite ? { overwrite: { targetHash } } : {}),
        source: entry.source,
      },
    },
  };
};

/** Plans every entry item of the bundle. */
export const planEntries = async (
  context: ChangeSetServiceContext,
  input: EntriesInput,
): Promise<{ items: EntryPlanItem[]; writes: EntryWrite[] }> => {
  const targets = await loadTargets(context, input.entries, input.promotionKey);
  const items: EntryPlanItem[] = [];
  const writes: EntryWrite[] = [];
  const readableFieldsOf = createReadableFieldsOf(context);
  const claimed = new Map<string, string>();
  for (const record of input.entries) {
    const entryId = (record.singleton ? targets.singletons.get(record.modelId) : undefined) ?? record.id;
    const target = targets.entries.get(entryId);
    const item: ItemContext = {
      context,
      input,
      record,
      entryId,
      target,
      heads: target?.site_id === context.site.id ? (targets.heads.get(entryId) ?? []) : [],
      activeModel: resolveModelById(context.snapshot, record.modelId),
      model: resolveModelById(input.proposed, record.modelId),
      pending: targets.pending.get(entryId),
      readableFieldsOf,
      claimed,
    };
    for (const entry of record.locales) {
      const planned = await planLocale(item, entry);
      items.push(planned.plan);
      if (planned.write) {
        writes.push(planned.write);
      }
    }
  }
  return { items, writes };
};
