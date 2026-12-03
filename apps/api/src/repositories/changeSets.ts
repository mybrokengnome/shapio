import type { Insertable, Kysely, Selectable, Transaction, Updateable } from 'kysely';
import { db } from '../db/index.js';
import type { ChangeSets, DB } from '../db/types.js';

type Executor = Kysely<DB> | Transaction<DB>;

export type ChangeSetRow = Selectable<ChangeSets>;
export type ChangeSetStatus = 'open' | 'scheduled' | 'shipping' | 'shipped' | 'failed' | 'discarded';

export const insert = (row: Insertable<ChangeSets>, trx: Executor = db) =>
  trx.insertInto('change_sets').values(row).returningAll().executeTakeFirstOrThrow();

/** By ID on any site: for jobs and the ship pipeline, which start from a set they already hold. */
export const findById = (id: string, executor: Executor = db) =>
  executor.selectFrom('change_sets').selectAll().where('id', '=', id).executeTakeFirst();

export const lockById = (id: string, trx: Transaction<DB>) =>
  trx.selectFrom('change_sets').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();

/** By ID on one site (sites plan §H): another site's set reads as not found. For request-driven services. */
export const findOnSite = (siteId: string, id: string, executor: Executor = db) =>
  executor
    .selectFrom('change_sets')
    .selectAll()
    .where('id', '=', id)
    .where('site_id', '=', siteId)
    .executeTakeFirst();

export const lockOnSite = (siteId: string, id: string, trx: Transaction<DB>) =>
  trx
    .selectFrom('change_sets')
    .selectAll()
    .where('id', '=', id)
    .where('site_id', '=', siteId)
    .forUpdate()
    .executeTakeFirst();

/** Applies changes and bumps the version, optionally only at an expected version. */
export const update = (
  id: string,
  changes: Updateable<ChangeSets>,
  now: Date,
  trx: Executor = db,
  expectedVersion?: number,
) =>
  trx
    .updateTable('change_sets')
    .set((eb) => ({ ...changes, version: eb('version', '+', eb.lit(1)), updated_at: now }))
    .where('id', '=', id)
    .$if(expectedVersion !== undefined, (qb) => qb.where('version', '=', expectedVersion ?? 0))
    .returningAll()
    .executeTakeFirst();

/**
 * The local set holding an upstream set's promotion key (plan promotion: one local set per upstream set), any
 * status; a discarded set has given its key up (`clearPromotionKey`).
 */
export const findByPromotionKey = (siteId: string, promotionKey: string, executor: Executor = db) =>
  executor
    .selectFrom('change_sets')
    .selectAll()
    .where('site_id', '=', siteId)
    .where('promotion_key', '=', promotionKey)
    .executeTakeFirst();

/** Frees a discarded arrived set's promotion key, so the upstream set can be pulled again. No version bump. */
export const clearPromotionKey = (id: string, trx: Executor = db) =>
  trx.updateTable('change_sets').set({ promotion_key: null }).where('id', '=', id).executeTakeFirst();

/**
 * Sets or empties the media a pulled set keeps until it ships (`promotion_media`). No version bump: the ship
 * and a discard empty it, neither is an edit of the set.
 */
export const setPromotionMedia = (id: string, media: string | null, trx: Executor = db) =>
  trx.updateTable('change_sets').set({ promotion_media: media }).where('id', '=', id).executeTakeFirst();

/** Approval states of a set (plan approval). */
export type ApprovalStatus = 'none' | 'requested' | 'approved' | 'changes_requested';

/**
 * Writes approval columns WITHOUT bumping the version (plan approval): approving or asking for approval is
 * not an edit of the set, so an editor's open page does not go stale because someone approved it.
 */
export const updateApproval = (
  id: string,
  changes: Pick<
    Updateable<ChangeSets>,
    | 'approval_status'
    | 'approval_note'
    | 'approval_requested_by'
    | 'approval_requested_by_token'
    | 'approval_requested_at'
    | 'approval_workflow'
    | 'approval_round'
    | 'approval_stage'
    | 'approval_fingerprint'
    | 'approved_at_ship'
  >,
  trx: Executor = db,
) =>
  trx.updateTable('change_sets').set(changes).where('id', '=', id).returningAll().executeTakeFirstOrThrow();

export type ChangeSetListRow = ChangeSetRow & { entry_items: string | null; schema_items: string | null };

/** One site's sets, newest first (keyset on created_at, id), with item counts. */
export const list = (
  filter: {
    siteId: string;
    statuses: readonly ChangeSetStatus[];
    /** Only sets in these approval states (all without). */
    approvalStatuses?: readonly ApprovalStatus[];
    after?: { createdAt: Date; id: string };
    limit: number;
  },
  executor: Executor = db,
): Promise<ChangeSetListRow[]> => {
  let query = executor
    .selectFrom('change_sets')
    .selectAll('change_sets')
    .select((eb) => [
      eb
        .selectFrom('change_set_items')
        .select(eb.fn.countAll<string>().as('n'))
        .whereRef('change_set_items.change_set_id', '=', 'change_sets.id')
        .where('change_set_items.kind', '=', 'entry')
        .as('entry_items'),
      eb
        .selectFrom('change_set_items')
        .select(eb.fn.countAll<string>().as('n'))
        .whereRef('change_set_items.change_set_id', '=', 'change_sets.id')
        .where('change_set_items.kind', '=', 'schema')
        .as('schema_items'),
    ])
    .where('site_id', '=', filter.siteId)
    .where('status', 'in', filter.statuses)
    .$if(filter.approvalStatuses !== undefined, (qb) =>
      qb.where('approval_status', 'in', filter.approvalStatuses ?? []),
    )
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(filter.limit);
  if (filter.after) {
    const { createdAt, id } = filter.after;
    query = query.where((eb) =>
      eb.or([
        eb('created_at', '<', createdAt),
        eb.and([eb('created_at', '=', createdAt), eb('id', '<', id)]),
      ]),
    );
  }
  return query.execute();
};

/**
 * Titles of change sets with their site, for ledger rows ("changed by set X on site A": a schema set
 * converts other sites' content too) and "also changed in".
 */
export const findTitles = (ids: readonly string[], executor: Executor = db) =>
  ids.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('change_sets')
        .innerJoin('sites', 'sites.id', 'change_sets.site_id')
        .select(['change_sets.id', 'change_sets.title', 'change_sets.site_id', 'sites.key as site_key'])
        .where('change_sets.id', 'in', ids)
        .execute();

/** Display names of admins, tokens and app users (who created a set, made a revision; one query each kind). */
export const findActorNames = async (
  ids: { adminIds: readonly string[]; tokenIds: readonly string[]; appUserIds?: readonly string[] },
  executor: Executor = db,
): Promise<Map<string, string>> => {
  const names = new Map<string, string>();
  if (ids.adminIds.length > 0) {
    const rows = await executor
      .selectFrom('admin_users')
      .select(['id', 'name'])
      .where('id', 'in', ids.adminIds)
      .execute();
    rows.forEach((row) => names.set(row.id, row.name));
  }
  if (ids.tokenIds.length > 0) {
    const rows = await executor
      .selectFrom('api_tokens')
      .select(['id', 'name'])
      .where('id', 'in', ids.tokenIds)
      .execute();
    rows.forEach((row) => names.set(row.id, row.name));
  }
  if (ids.appUserIds && ids.appUserIds.length > 0) {
    const rows = await executor
      .selectFrom('app_users')
      .select(['id', 'name', 'email'])
      .where('id', 'in', ids.appUserIds)
      .execute();
    rows.forEach((row) => names.set(row.id, row.name || row.email));
  }
  return names;
};
