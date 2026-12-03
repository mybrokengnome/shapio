import type { ExpressionBuilder, Kysely, Transaction } from 'kysely';
import { db } from '../db/index.js';
import type { DB } from '../db/types.js';

type Executor = Kysely<DB> | Transaction<DB>;

const COLUMNS = [
  'id',
  'site_id',
  'model_id',
  'owner_app_user_id',
  'created_by_admin_id',
  'created_at',
  'updated_at',
  'deleted_at',
] as const;

export type NewEntry = {
  /** A given ID (an entry a pulled change set creates keeps its upstream ID); generated when absent. */
  id?: string;
  /** The site the entry belongs to, for good: entries never move between sites. */
  siteId: string;
  modelId: string;
  /** The root of the model's family (the model itself for a root), from the caller's schema: where a home is stored. */
  rootModelId: string;
  ownerAppUserId: string | null;
  createdByAdminId: string | null;
};

/**
 * The model, only if it may hold entries on the site: shared, or the site's own (plan site-schema), and
 * without a home workspace or with this site as its home (plan shared-content, D5). Otherwise the subquery
 * is empty and the insert fails (the model column is required), so an entry can never land on a site whose
 * view lacks its model, or outside its type's home, whatever resolved it. The home is stored on a family's
 * root only, so a child kind is checked through its root (`rootModelId`), as the transfer import does.
 */
const modelInScope = (entry: NewEntry) => (eb: ExpressionBuilder<DB, 'entries'>) =>
  eb
    .selectFrom('models')
    .select('models.id')
    .where('models.id', '=', entry.modelId)
    .where((scope) =>
      scope.or([scope('models.site_id', 'is', null), scope('models.site_id', '=', entry.siteId)]),
    )
    .where((root) =>
      root.exists(
        root
          .selectFrom('models as root')
          .select('root.id')
          .where('root.id', '=', entry.rootModelId)
          .where((home) =>
            home.or([home('root.home_site_id', 'is', null), home('root.home_site_id', '=', entry.siteId)]),
          ),
      ),
    );

export const insert = (entry: NewEntry, trx: Executor = db) =>
  trx
    .insertInto('entries')
    .values({
      ...(entry.id ? { id: entry.id } : {}),
      site_id: entry.siteId,
      model_id: modelInScope(entry),
      owner_app_user_id: entry.ownerAppUserId,
      created_by_admin_id: entry.createdByAdminId,
    })
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();

export type EntryRow = Awaited<ReturnType<typeof insert>>;

/** One model, or any of a family's (plan polymorphic-types: a route reads its model's family). */
type ModelScope = string | readonly string[];

const modelIdsOf = (scope: ModelScope): readonly string[] => (typeof scope === 'string' ? [scope] : scope);

/**
 * A live entry of a model (or of any model of `modelId` when it is a list) on one site. Another site's entry
 * reads as missing (sites plan §H: the site is a tenancy boundary), exactly like an entry that does not exist.
 */
export const findLive = (id: string, modelId: ModelScope, siteId: string, executor: Executor = db) =>
  executor
    .selectFrom('entries')
    .select(COLUMNS)
    .where('id', '=', id)
    .where('model_id', 'in', modelIdsOf(modelId))
    .where('site_id', '=', siteId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();

/**
 * Locks a live entry of one site for the rest of the transaction: every write to one entry is serialized.
 * Another site's entry reads as missing. The no-key level (PostgreSQL; MySQL and SQLite take their exclusive
 * row lock): other transactions that only reference the row, such as another workspace's link to a shared
 * entry (its foreign-key check), never make the entry's own editors wait (plan shared-content, D8).
 */
export const lockLive = (id: string, modelId: ModelScope, siteId: string, trx: Transaction<DB>) =>
  trx
    .selectFrom('entries')
    .select(COLUMNS)
    .where('id', '=', id)
    .where('model_id', 'in', modelIdsOf(modelId))
    .where('site_id', '=', siteId)
    .where('deleted_at', 'is', null)
    .forNoKeyUpdate()
    .executeTakeFirst();

/**
 * `lockLive` for a delete: the full exclusive row lock, so the delete waits for every transaction still adding
 * a reference to the entry, and they wait for it.
 */
export const lockLiveForDelete = (id: string, modelId: ModelScope, siteId: string, trx: Transaction<DB>) =>
  trx
    .selectFrom('entries')
    .select(COLUMNS)
    .where('id', '=', id)
    .where('model_id', 'in', modelIdsOf(modelId))
    .where('site_id', '=', siteId)
    .where('deleted_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();

export const touch = (id: string, now: Date, trx: Executor = db) =>
  trx.updateTable('entries').set({ updated_at: now }).where('id', '=', id).execute();

export const softDelete = (id: string, now: Date, trx: Executor = db) =>
  trx.updateTable('entries').set({ deleted_at: now, updated_at: now }).where('id', '=', id).execute();

/** Soft-deletes entries left with no head at all (e.g. after their only locale was removed). */
export const softDeleteHeadless = (modelIds: readonly string[] | null, now: Date, trx: Executor = db) => {
  let query = trx
    .updateTable('entries')
    .set({ deleted_at: now, updated_at: now })
    .where('deleted_at', 'is', null)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb.selectFrom('entry_heads').select('entry_id').whereRef('entry_heads.entry_id', '=', 'entries.id'),
        ),
      ),
    );
  if (modelIds) {
    query = query.where('model_id', 'in', modelIds);
  }
  return query.executeTakeFirst();
};

/** Live entries of a model on one site (a singleton holds at most one per site). */
export const countLive = async (
  modelId: string,
  siteId: string,
  executor: Executor = db,
): Promise<number> => {
  const row = await executor
    .selectFrom('entries')
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .where('model_id', '=', modelId)
    .where('site_id', '=', siteId)
    .where('deleted_at', 'is', null)
    .executeTakeFirstOrThrow();
  return Number(row.count);
};

/**
 * The most live entries of a model any one site holds (a model may become a singleton only when no site
 * holds more than one entry).
 */
export const maxLivePerSite = async (modelId: string, executor: Executor = db): Promise<number> => {
  const row = await executor
    .selectFrom('entries')
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .where('model_id', '=', modelId)
    .where('deleted_at', 'is', null)
    .groupBy('site_id')
    .orderBy('count', 'desc')
    .limit(1)
    .executeTakeFirst();
  return Number(row?.count ?? 0);
};

/**
 * Live entries of a model (or of any of a family's models) on one site among `ids` (relation target checks:
 * relations never cross sites).
 */
export const findLiveIds = async (
  modelId: ModelScope,
  ids: readonly string[],
  siteId: string,
  executor: Executor = db,
) => {
  if (ids.length === 0 || modelIdsOf(modelId).length === 0) {
    return [];
  }
  const rows = await executor
    .selectFrom('entries')
    .select('id')
    .where('model_id', 'in', modelIdsOf(modelId))
    .where('site_id', '=', siteId)
    .where('id', 'in', ids)
    .where('deleted_at', 'is', null)
    .execute();
  return rows.map((row) => row.id);
};

/** Locks an entry row (live or not) for the rest of the transaction. */
export const lockById = (id: string, trx: Transaction<DB>) =>
  trx.selectFrom('entries').select(COLUMNS).where('id', '=', id).forUpdate().executeTakeFirst();

/** Entries by ID, live or not (relation targets, findings' row filters). */
export const findByIds = (ids: readonly string[], executor: Executor = db) =>
  ids.length === 0
    ? Promise.resolve([])
    : executor.selectFrom('entries').select(COLUMNS).where('id', 'in', ids).execute();

/** A page of live entry IDs in ID order, optionally of some models (health sweeps). */
export const listLiveIdsAfter = (
  input: { after: string | null; limit: number; modelIds?: readonly string[] },
  executor: Executor = db,
) => {
  let query = executor
    .selectFrom('entries')
    .select(['id', 'model_id'])
    .where('deleted_at', 'is', null)
    .orderBy('id')
    .limit(input.limit);
  if (input.after) {
    query = query.where('id', '>', input.after);
  }
  if (input.modelIds) {
    query =
      input.modelIds.length === 0
        ? query.where((eb) => eb.lit(false))
        : query.where('model_id', 'in', input.modelIds);
  }
  return query.execute();
};

/** Live entries per model on one site (one GROUP BY; the content counts of models without row filters). */
export const countLiveByModel = (siteId: string, modelIds: readonly string[], executor: Executor = db) =>
  modelIds.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('entries')
        .select(['model_id', ({ fn }) => fn.countAll<string>().as('count')])
        .where('site_id', '=', siteId)
        .where('model_id', 'in', modelIds)
        .where('deleted_at', 'is', null)
        // An entry with no heads (none created yet, or its last locale removed) is not in any list.
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('entry_heads')
              .select('entry_id')
              .whereRef('entry_heads.entry_id', '=', 'entries.id'),
          ),
        )
        .groupBy('model_id')
        .execute();

/**
 * The entry's site as a subquery, for rows that carry a copy of it (heads, unique values, the publication
 * log, findings, schedules): a composite foreign key to `entries (id, site_id)` keeps the copy equal.
 * Pass the outer query's executor; the subquery is compiled into the outer statement.
 */
export const entrySiteOf = (executor: Executor, entryId: string) =>
  executor.selectFrom('entries').select('entries.site_id').where('entries.id', '=', entryId);

/** The entry's creation time, copied onto each head (`entry_heads.entry_created_at`, the default list order). */
export const entryCreatedAtOf = (executor: Executor, entryId: string) =>
  executor.selectFrom('entries').select('entries.created_at').where('entries.id', '=', entryId);

/** Which of these models have a live entry in any site (one query). */
export const findModelsWithLiveEntries = async (
  modelIds: readonly string[],
  executor: Executor = db,
): Promise<Set<string>> => {
  if (modelIds.length === 0) {
    return new Set();
  }
  const rows = await executor
    .selectFrom('entries')
    .select('model_id')
    .distinct()
    .where('model_id', 'in', [...new Set(modelIds)])
    .where('deleted_at', 'is', null)
    .execute();
  return new Set(rows.map((row) => row.model_id));
};

/**
 * Live entries of a model on sites other than `siteId`, per site (a definition can only move to one site
 * while no other site holds entries of it: plan site-schema, rule 2). Deleted ones do not count: once the
 * model is not in their site's view they can no longer be restored, and the trash purge removes them.
 */
export const countBySiteOutside = (modelId: string, siteId: string, executor: Executor = db) =>
  executor
    .selectFrom('entries')
    .select((eb) => ['site_id', eb.fn.countAll<number | string | bigint>().as('count')])
    .where('model_id', '=', modelId)
    .where('site_id', '<>', siteId)
    .where('deleted_at', 'is', null)
    .groupBy('site_id')
    .orderBy('site_id')
    .execute();

/**
 * Live entries outside one site whose PUBLISHED heads link to live entries of these models on it (any locale),
 * per linking site: what clearing a home would cut off (plan shared-content, D1). Across workspaces only
 * published links count and block (D6, as `relationEdges.countReferrersElsewhere`): a draft elsewhere cannot
 * hold the home back, and fails its own publish once the target is gone.
 */
export const countLinkersBySiteOutside = (
  modelIds: readonly string[],
  siteId: string,
  executor: Executor = db,
) =>
  executor
    .selectFrom('relation_edges')
    .innerJoin('entries as target', 'target.id', 'relation_edges.target_entry_id')
    .innerJoin('entries as source', 'source.id', 'relation_edges.source_entry_id')
    .select((eb) => [
      'source.site_id as site_id',
      eb.fn.count<number | string | bigint>('relation_edges.source_entry_id').distinct().as('count'),
    ])
    .where('target.model_id', 'in', modelIds)
    .where('target.site_id', '=', siteId)
    .where('target.deleted_at', 'is', null)
    .where('source.site_id', '<>', siteId)
    .where('source.deleted_at', 'is', null)
    .where('relation_edges.state', '=', 'published')
    .groupBy('source.site_id')
    .orderBy('source.site_id')
    .execute();

/** Moves an entry to another model of its family (change kind, plan polymorphic-types). */
export const changeModel = (id: string, modelId: string, now: Date, trx: Executor = db) =>
  trx.updateTable('entries').set({ model_id: modelId, updated_at: now }).where('id', '=', id).execute();
