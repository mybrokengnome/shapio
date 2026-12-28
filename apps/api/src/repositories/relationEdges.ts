import type { Kysely, RawBuilder, SqlBool, Transaction } from 'kysely';
import type { HeadState } from '../content/model.js';
import type { RelationEdge } from '../content/relations.js';
import { db } from '../db/index.js';
import type { DB } from '../db/types.js';

type Executor = Kysely<DB> | Transaction<DB>;

/** Replaces one head's edges (derived from its JSON). Deleting a head cascades its edges. */
export const replaceForHead = async (
  head: { entryId: string; locale: string; state: HeadState },
  edges: readonly RelationEdge[],
  trx: Executor = db,
) => {
  await trx
    .deleteFrom('relation_edges')
    .where('source_entry_id', '=', head.entryId)
    .where('locale', '=', head.locale)
    .where('state', '=', head.state)
    .execute();
  if (edges.length === 0) {
    return;
  }
  await trx
    .insertInto('relation_edges')
    .values(
      edges.map((edge) => ({
        source_entry_id: head.entryId,
        locale: head.locale,
        state: head.state,
        field_id: edge.fieldId,
        position: edge.position,
        target_entry_id: edge.targetEntryId,
      })),
    )
    .execute();
};

/**
 * Which entries of the target's own workspace link to it ("linked from", delete protection). Entries of other
 * workspaces linking to a shared entry are only counted (`countReferrersElsewhere`), never listed.
 */
export type ReferrerScope = {
  targetEntryId: string;
  siteId: string;
  /** Only these models; every model when absent. */
  modelIds?: readonly string[];
  /** A compiled row filter over the `entries` row aliased `e`. */
  rowFilter?: RawBuilder<unknown> | null;
};

/** Edges from other live entries in the scope to the target, joined to their entries as `e`. */
const edgesIn = (scope: ReferrerScope, executor: Executor) => {
  const rowFilter = scope.rowFilter?.$castTo<SqlBool>();
  const { modelIds } = scope;
  return executor
    .selectFrom('relation_edges as r')
    .innerJoin('entries as e', 'e.id', 'r.source_entry_id')
    .where('r.target_entry_id', '=', scope.targetEntryId)
    .where('r.source_entry_id', '!=', scope.targetEntryId)
    .where('e.site_id', '=', scope.siteId)
    .where('e.deleted_at', 'is', null)
    .$call((qb) => (modelIds ? qb.where('e.model_id', 'in', modelIds) : qb))
    .$call((qb) => (rowFilter ? qb.where(rowFilter) : qb));
};

/** How many distinct entries of each model link to the target, within the scope. */
export const countReferrersByModel = async (scope: ReferrerScope, executor: Executor = db) => {
  if (scope.modelIds?.length === 0) {
    return [];
  }
  const rows = await edgesIn(scope, executor)
    .select((eb) => ['e.model_id', eb.fn.count<number | string | bigint>('e.id').distinct().as('entries')])
    .groupBy('e.model_id')
    .execute();
  return rows.map((row) => ({ modelId: row.model_id, entries: Number(row.entries) }));
};

/** The newest linking entries within the scope, with their ownership (for row masks). */
export const findReferrerEntries = (scope: ReferrerScope, limit: number, executor: Executor = db) =>
  edgesIn(scope, executor)
    .select(['e.id', 'e.model_id', 'e.created_by_admin_id', 'e.owner_app_user_id', 'e.updated_at'])
    .distinct()
    .orderBy('e.updated_at', 'desc')
    .orderBy('e.id')
    .limit(limit)
    .execute();

/** The locales and head states in which each of the given entries links to the target. */
export const findLinksFrom = (
  targetEntryId: string,
  sourceEntryIds: readonly string[],
  executor: Executor = db,
) =>
  sourceEntryIds.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('relation_edges')
        .select(['source_entry_id', 'locale', 'state'])
        .distinct()
        .where('target_entry_id', '=', targetEntryId)
        .where('source_entry_id', 'in', sourceEntryIds)
        .execute();

/**
 * Live entries of workspaces other than `siteId` whose PUBLISHED heads point at this entry, counted per
 * workspace (distinct entries, any locale), with the workspace's key and name. Never their IDs or models.
 * Rule: across workspaces only published links count and block, so a draft in another
 * workspace can neither reveal itself to the home nor hold back its deletes; such a draft then fails its own
 * publish (`RELATION_TARGET_MISSING`). Links from the entry's own workspace count in every state.
 */
export const countReferrersElsewhere = async (
  targetEntryId: string,
  siteId: string,
  executor: Executor = db,
) =>
  (
    await executor
      .selectFrom('relation_edges')
      .innerJoin('entries', 'entries.id', 'relation_edges.source_entry_id')
      .innerJoin('sites', 'sites.id', 'entries.site_id')
      .select((eb) => [
        'sites.key',
        'sites.name',
        eb.fn.count<number | string | bigint>('relation_edges.source_entry_id').distinct().as('entries'),
      ])
      .where('relation_edges.target_entry_id', '=', targetEntryId)
      .where('entries.site_id', '<>', siteId)
      .where('entries.deleted_at', 'is', null)
      .where('relation_edges.state', '=', 'published')
      .groupBy(['sites.id', 'sites.key', 'sites.name'])
      .orderBy('sites.key')
      .execute()
  ).map((row) => ({ key: row.key, name: row.name, entries: Number(row.entries) }));

/** One head's outgoing edges (content health: links to deleted or unpublished entries). */
export const listForEntryState = (entryId: string, state: HeadState, executor: Executor = db) =>
  executor
    .selectFrom('relation_edges')
    .select(['locale', 'field_id', 'position', 'target_entry_id'])
    .where('source_entry_id', '=', entryId)
    .where('state', '=', state)
    .orderBy('locale')
    .orderBy('field_id')
    .orderBy('position')
    .execute();
