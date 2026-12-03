import type { Kysely, Transaction } from 'kysely';
import type { HeadState } from '../content/model.js';
import type { RelationEdge } from '../content/relations.js';
import { db } from '../db/index.js';
import type { DB } from '../db/types.js';

type Executor = Kysely<DB> | Transaction<DB>;

/** Replaces one head's edges (derived from its JSON, ADR 0001). Deleting a head cascades its edges. */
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
 * Other entries of the target's own workspace whose heads point at this entry ("used in", delete protection).
 * Entries of other workspaces linking to a shared entry (plan shared-content, D6) are only counted
 * (`countReferrersElsewhere`), never listed.
 */
export const findReferrers = (
  targetEntryId: string,
  siteId: string,
  limit: number,
  executor: Executor = db,
) =>
  executor
    .selectFrom('relation_edges')
    .innerJoin('entries', 'entries.id', 'relation_edges.source_entry_id')
    .select([
      'relation_edges.source_entry_id',
      'entries.model_id',
      'relation_edges.locale',
      'relation_edges.state',
    ])
    .distinct()
    .where('relation_edges.target_entry_id', '=', targetEntryId)
    .where('relation_edges.source_entry_id', '!=', targetEntryId)
    .where('entries.site_id', '=', siteId)
    .where('entries.deleted_at', 'is', null)
    .limit(limit)
    .execute();

/**
 * Live entries of workspaces other than `siteId` whose PUBLISHED heads point at this entry, counted per
 * workspace (distinct entries, any locale), with the workspace's key and name. Never their IDs or models.
 * Rule (plan shared-content, D6): across workspaces only published links count and block, so a draft in another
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
