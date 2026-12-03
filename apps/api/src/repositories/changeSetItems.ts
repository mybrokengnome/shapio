import type { ExpressionBuilder, Kysely, Selectable, Transaction } from 'kysely';
import type { PromotionItem } from '../content/promotion/format.js';
import { db } from '../db/index.js';
import { jsonObject } from '../db/sql/json.js';
import { rowLessThan } from '../db/sql/rows.js';
import { uuidParam } from '../db/sql/values.js';
import type { ChangeSetItems, DB, JsonObject } from '../db/types.js';

type Executor = Kysely<DB> | Transaction<DB>;

export type ChangeSetItemRow = Selectable<ChangeSetItems>;

/** Item states the open sets (not shipped, failed for good, or discarded) are in: an entry there is assigned. */
const ACTIVE_SET_STATUSES = ['open', 'scheduled', 'shipping', 'failed'] as const;

export const listForSet = (changeSetId: string, executor: Executor = db) =>
  executor
    .selectFrom('change_set_items')
    .selectAll()
    .where('change_set_id', '=', changeSetId)
    .orderBy('position')
    .orderBy('id')
    .execute();

const nextPosition = (changeSetId: string) => (eb: ExpressionBuilder<DB, 'change_set_items'>) =>
  eb
    .selectFrom('change_set_items')
    .select((sub) => sub.fn.coalesce(sub(sub.fn.max('position'), '+', sub.lit(1)), sub.lit(0)).as('next'))
    .where('change_set_id', '=', changeSetId);

/**
 * An item's site is a copy of its set's (sites plan §H). Composite foreign keys tie it to the set and to the
 * item's entry, so an item can never reference another site's entry: the insert fails instead.
 */
const setSiteOf = (changeSetId: string) => (eb: ExpressionBuilder<DB, 'change_set_items'>) =>
  eb.selectFrom('change_sets').select('site_id').where('id', '=', changeSetId);

/** Adds an entry item; undefined when the set already has this (entry, locale). */
export const insertEntryItem = (
  item: {
    changeSetId: string;
    entryId: string;
    modelId: string;
    locale: string;
    action: 'publish' | 'unpublish';
    sourceRevisionId?: string | null;
  },
  trx: Executor = db,
) =>
  trx
    .insertInto('change_set_items')
    .values({
      change_set_id: item.changeSetId,
      site_id: setSiteOf(item.changeSetId),
      kind: 'entry',
      position: nextPosition(item.changeSetId),
      entry_id: item.entryId,
      model_id: item.modelId,
      locale: item.locale,
      action: item.action,
      source_revision_id: item.sourceRevisionId ?? null,
    })
    .onConflict((oc) =>
      oc.columns(['change_set_id', 'entry_id', 'locale']).where('kind', '=', 'entry').doNothing(),
    )
    .returningAll()
    .executeTakeFirst();

/** Many restore items at once (positions in input order). */
export const insertEntryItems = async (
  changeSetId: string,
  items: ReadonlyArray<{
    entryId: string;
    modelId: string;
    locale: string;
    action: 'publish' | 'unpublish';
    sourceRevisionId: string | null;
  }>,
  trx: Executor = db,
) => {
  if (items.length === 0) {
    return;
  }
  await trx
    .insertInto('change_set_items')
    .values(
      items.map((item, position) => ({
        change_set_id: changeSetId,
        site_id: setSiteOf(changeSetId),
        kind: 'entry',
        position,
        entry_id: item.entryId,
        model_id: item.modelId,
        locale: item.locale,
        action: item.action,
        source_revision_id: item.sourceRevisionId,
      })),
    )
    .execute();
};

/**
 * One entry item of a pulled set (plan promotion): `source_revision_id` stays null, `promotion` holds the rest.
 * `entryId` is null for an entry the ship creates (`promotion.newEntryId` names it).
 */
export type NewPromotionItem = {
  entryId: string | null;
  modelId: string;
  locale: string;
  action: 'publish' | 'unpublish';
  promotion: PromotionItem;
};

/** A pulled set's entry items, in bundle order, after any already in the set. */
export const insertPromotionItems = async (
  changeSetId: string,
  items: readonly NewPromotionItem[],
  trx: Executor = db,
) => {
  if (items.length === 0) {
    return;
  }
  const first = await trx
    .selectFrom('change_set_items')
    .select((eb) => eb.fn.coalesce(eb(eb.fn.max('position'), '+', eb.lit(1)), eb.lit(0)).as('next'))
    .where('change_set_id', '=', changeSetId)
    .executeTakeFirst();
  const start = Number(first?.next ?? 0);
  await trx
    .insertInto('change_set_items')
    .values(
      items.map((item, index) => ({
        change_set_id: changeSetId,
        site_id: setSiteOf(changeSetId),
        kind: 'entry',
        position: start + index,
        entry_id: item.entryId,
        model_id: item.modelId,
        locale: item.locale,
        action: item.action,
        source_revision_id: null,
        promotion: JSON.stringify(item.promotion),
      })),
    )
    .execute();
};

/** Names the entry the ship just created on the items that create it (`refs`: item IDs). */
export const fillEntryId = (itemIds: readonly string[], entryId: string, trx: Executor = db) =>
  trx
    .updateTable('change_set_items')
    .set({ entry_id: entryId })
    .where('id', 'in', itemIds)
    .where('entry_id', 'is', null)
    .execute();

export const insertSchemaItem = (changeSetId: string, schemaDraftId: string, trx: Executor = db) =>
  trx
    .insertInto('change_set_items')
    .values({
      change_set_id: changeSetId,
      site_id: setSiteOf(changeSetId),
      kind: 'schema',
      position: nextPosition(changeSetId),
      schema_draft_id: schemaDraftId,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

export const deleteItem = (changeSetId: string, itemId: string, trx: Executor = db) =>
  trx
    .deleteFrom('change_set_items')
    .where('change_set_id', '=', changeSetId)
    .where('id', '=', itemId)
    .returningAll()
    .executeTakeFirst();

export const setStatusAll = (changeSetId: string, status: 'pending' | 'done', trx: Executor = db) =>
  trx
    .updateTable('change_set_items')
    .set({ status, error: null })
    .where('change_set_id', '=', changeSetId)
    .execute();

export const markFailed = (changeSetId: string, itemId: string, error: string, trx: Executor = db) =>
  trx
    .updateTable('change_set_items')
    .set({ status: 'failed', error })
    .where('change_set_id', '=', changeSetId)
    .where('id', '=', itemId)
    .execute();

export const saveShipState = (itemId: string, state: unknown, trx: Executor = db) =>
  trx
    .updateTable('change_set_items')
    .set({ ship_state: JSON.stringify(state) })
    .where('id', '=', itemId)
    .executeTakeFirst();

export const clearShipState = (changeSetId: string, trx: Executor = db) =>
  trx
    .updateTable('change_set_items')
    .set({ ship_state: null })
    .where('change_set_id', '=', changeSetId)
    .execute();

export type UnassignedRow = {
  entry_id: string;
  model_id: string;
  locale: string;
  status: 'draft' | 'modified';
  updated_at: Date;
};

/**
 * Drafts not yet in an active change set: never published (`draft`) or differing from the live revision
 * (`modified`), newest first (keyset on updated_at, entry, locale).
 */
export const listUnassigned = (
  filter: {
    siteId: string;
    after?: { updatedAt: Date; entryId: string; locale: string };
    limit: number;
  },
  executor: Executor = db,
): Promise<UnassignedRow[]> => {
  let query = executor
    .selectFrom('entry_heads as d')
    .innerJoin('entries as e', 'e.id', 'd.entry_id')
    .leftJoin('entry_heads as p', (join) =>
      join
        .onRef('p.entry_id', '=', 'd.entry_id')
        .onRef('p.locale', '=', 'd.locale')
        .on('p.state', '=', 'published'),
    )
    .select([
      'd.entry_id',
      'd.model_id',
      'd.locale',
      'd.updated_at',
      (eb) =>
        eb
          .case()
          .when('p.entry_id', 'is', null)
          .then(eb.val('draft'))
          .else(eb.val('modified'))
          .end()
          .$castTo<'draft' | 'modified'>()
          .as('status'),
    ])
    .where('d.site_id', '=', filter.siteId)
    .where('d.state', '=', 'draft')
    .where('e.deleted_at', 'is', null)
    .where((eb) =>
      eb.or([
        eb('p.entry_id', 'is', null),
        eb('p.revision_id', '<>', eb.ref('d.revision_id')),
        eb('d.autosaved_at', 'is not', null),
      ]),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('change_set_items as i')
            .innerJoin('change_sets as s', 's.id', 'i.change_set_id')
            .select((sub) => sub.lit(1).as('one'))
            .whereRef('i.entry_id', '=', 'd.entry_id')
            .whereRef('i.locale', '=', 'd.locale')
            .where('s.status', 'in', ACTIVE_SET_STATUSES),
        ),
      ),
    )
    .orderBy('d.updated_at', 'desc')
    .orderBy('d.entry_id', 'desc')
    .orderBy('d.locale', 'desc')
    .limit(filter.limit);
  if (filter.after) {
    const { updatedAt, entryId, locale } = filter.after;
    query = query.where((eb) =>
      rowLessThan(
        ['d.updated_at', 'd.entry_id', 'd.locale'],
        [eb.val(updatedAt), uuidParam(entryId), eb.val(locale)],
      ),
    );
  }
  return query.execute();
};

/** Whether the set holds an item of this entry and locale (any action). */
export const hasEntryItem = async (
  changeSetId: string,
  entryId: string,
  locale: string,
  executor: Executor = db,
): Promise<boolean> =>
  (await executor
    .selectFrom('change_set_items')
    .select('id')
    .where('change_set_id', '=', changeSetId)
    .where('kind', '=', 'entry')
    .where('entry_id', '=', entryId)
    .where('locale', '=', locale)
    .executeTakeFirst()) !== undefined;

/** Every head of these entries (titles, review diffs, draft versions). */
export const findHeadsForEntries = (entryIds: readonly string[], executor: Executor = db) =>
  entryIds.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('entry_heads')
        .select(['entry_id', 'model_id', 'locale', 'state', 'revision_id', 'data', 'version', 'autosaved_at'])
        .where('entry_id', 'in', entryIds)
        .execute();

export type EntryHeadRow = Awaited<ReturnType<typeof findHeadsForEntries>>[number];

/** The draft head version of each (entry, locale) of these entries (the approval fingerprint's input). */
export const findDraftVersions = (entryIds: readonly string[], executor: Executor = db) =>
  entryIds.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('entry_heads')
        .select(['entry_id', 'locale', 'version'])
        .where('entry_id', 'in', entryIds)
        .where('state', '=', 'draft')
        .execute();

/** The items of several sets, with only what the approval fingerprint reads. */
export const listFingerprintFieldsForSets = (changeSetIds: readonly string[], executor: Executor = db) =>
  changeSetIds.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('change_set_items')
        .select([
          'id',
          'change_set_id',
          'kind',
          'action',
          'source_revision_id',
          'entry_id',
          'locale',
          'promotion',
        ])
        .where('change_set_id', 'in', changeSetIds)
        .execute();

/**
 * Entries (distinct, every locale and state) of these models per site, with the site's key: the review of a
 * schema change lists what it affects on each site (option a: one schema, one snapshot per affected site).
 */
export const countEntriesBySite = (modelIds: readonly string[], executor: Executor = db) =>
  modelIds.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('entry_heads as h')
        .innerJoin('sites as s', 's.id', 'h.site_id')
        .innerJoin('entries as e', 'e.id', 'h.entry_id')
        .select((eb) => ['s.id', 's.key', eb.fn.count<string>('h.entry_id').distinct().as('entries')])
        .where('h.model_id', 'in', modelIds)
        .where('e.deleted_at', 'is', null)
        .groupBy(['s.id', 's.key'])
        .orderBy('s.key')
        .execute();

/** The entries among these that are not deleted. */
export const findLiveEntryIds = async (
  entryIds: readonly string[],
  executor: Executor = db,
): Promise<string[]> =>
  entryIds.length === 0
    ? []
    : (
        await executor
          .selectFrom('entries')
          .select('id')
          .where('id', 'in', [...new Set(entryIds)])
          .where('deleted_at', 'is', null)
          .execute()
      ).map((row) => row.id);

/** The entries among these that are not deleted, with their model now. */
export const findLiveEntryModels = (entryIds: readonly string[], executor: Executor = db) =>
  entryIds.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('entries')
        .select(['id', 'model_id'])
        .where('id', 'in', [...new Set(entryIds)])
        .where('deleted_at', 'is', null)
        .execute();

/**
 * Records the draft version each entry item that publishes its draft has now (when it is added or the set
 * is scheduled), so a scheduled ship can tell which drafts changed after review.
 */
export const recordReviewedDraftVersions = (changeSetId: string, trx: Executor = db, itemId?: string) =>
  trx
    .updateTable('change_set_items as i')
    .from('entry_heads as h')
    .set((eb) => ({ ship_state: jsonObject<JsonObject>({ reviewedDraftVersion: eb.ref('h.version') }) }))
    .whereRef('h.entry_id', '=', 'i.entry_id')
    .whereRef('h.locale', '=', 'i.locale')
    .where('h.state', '=', 'draft')
    .where('i.change_set_id', '=', changeSetId)
    .where('i.kind', '=', 'entry')
    .where('i.action', '=', 'publish')
    .where('i.source_revision_id', 'is', null)
    .$if(itemId !== undefined, (qb) => qb.where('i.id', '=', itemId ?? ''))
    .execute();

/** Change sets not yet shipped or discarded that hold an item of this entry (change kind waits for them). */
export const findUnfinishedSetsForEntry = (entryId: string, executor: Executor = db) =>
  executor
    .selectFrom('change_set_items as i')
    .innerJoin('change_sets as s', 's.id', 'i.change_set_id')
    .select(['s.id', 's.title'])
    .distinct()
    .where('i.entry_id', '=', entryId)
    .where('s.status', 'in', ['open', 'scheduled', 'shipping', 'failed'])
    .execute();
