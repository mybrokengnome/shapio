import type { Kysely, Transaction } from 'kysely';
import { matchesRowFilter } from '../content/compiler/policy.js';
import type { OtherWorkspaceReferrers } from '../content/errors.js';
import type { DB } from '../db/types.js';
import * as entriesRepository from '../repositories/entries.js';
import * as relationEdgesRepository from '../repositories/relationEdges.js';
import { assertEntryVisible, entryModelWithPolicy, type ContentServiceContext } from './contentAccess.js';
import { seesEverySite } from './networkScope.js';

type Executor = Kysely<DB> | Transaction<DB>;

/** A live entry of the entry's own workspace whose head links to it. */
export type ReferrerView = { entryId: string; modelId: string; locale: string; state: string };

/** Who links to an entry: the `ENTRY_REFERENCED` details, and the referrers read (plan shared-content, D6). */
export type ReferrersView = { referrers: ReferrerView[]; otherWorkspaces: OtherWorkspaceReferrers };

/** How many same-workspace referrers the read lists (the delete refusal lists 10). */
const READ_LIMIT = 50;

/**
 * Who links to an entry. Referrers in the request's workspace are listed (up to `limit`); those in other
 * workspaces (links to a shared entry) are counted only, never by entry, model, or workspace, except per
 * workspace (key, name, count) for a caller who sees every workspace.
 */
export const referrersOf = async (
  context: ContentServiceContext,
  id: string,
  limit: number,
  executor: Executor = context.db,
): Promise<ReferrersView> => {
  // One after the other: in a write transaction both read through its one connection.
  const rows = await relationEdgesRepository.findReferrers(id, context.site.id, limit, executor);
  const elsewhere = await relationEdgesRepository.countReferrersElsewhere(id, context.site.id, executor);
  const entries = elsewhere.reduce((sum, row) => sum + row.entries, 0);
  const workspaces = elsewhere.map(({ key, name, entries: count }) => ({
    workspace: { key, name },
    entries: count,
  }));
  return {
    referrers: rows.map((row) => ({
      entryId: row.source_entry_id,
      modelId: row.model_id,
      locale: row.locale,
      state: row.state,
    })),
    otherWorkspaces: { entries, ...(seesEverySite(context.actor) ? { workspaces } : {}) },
  };
};

/** The referrers the caller may read: their model's read policy and its row filter. */
const visibleReferrers = async (
  context: ContentServiceContext,
  referrers: readonly ReferrerView[],
): Promise<ReferrerView[]> => {
  const modelIds = [...new Set(referrers.map((referrer) => referrer.modelId))];
  const policies = new Map(
    await Promise.all(
      modelIds.map(
        async (modelId) =>
          [modelId, await context.permissions.evaluate(context.actor, { action: 'read', modelId })] as const,
      ),
    ),
  );
  const filtered = [...policies.values()].some((policy) => policy.allowed && policy.rowFilter);
  const rows = filtered
    ? new Map(
        (
          await entriesRepository.findByIds(
            [...new Set(referrers.map((referrer) => referrer.entryId))],
            context.db,
          )
        ).map((row) => [row.id, row]),
      )
    : null;
  return referrers.filter((referrer) => {
    const policy = policies.get(referrer.modelId);
    if (!policy?.allowed) {
      return false;
    }
    const row = rows?.get(referrer.entryId);
    return !policy.rowFilter || (row !== undefined && matchesRowFilter(policy.rowFilter, context.actor, row));
  });
};

/**
 * `GET /api/admin/content/:modelKey/:id/referrers`: who links to an entry, for the unpublish and delete
 * confirmations. Under the entry's own read permission; an entry of another workspace (a shared entry read from
 * elsewhere included) is not found. Same-workspace referrers are limited to those the caller may read.
 */
export const getReferrers = async (
  context: ContentServiceContext,
  modelKey: string,
  id: string,
): Promise<ReferrersView> => {
  const { model, policy } = await entryModelWithPolicy(context, modelKey, id, 'read');
  assertEntryVisible(
    policy,
    context.actor,
    await entriesRepository.findLive(id, model.definition.id, context.site.id, context.db),
    id,
  );
  const view = await referrersOf(context, id, READ_LIMIT);
  return { ...view, referrers: await visibleReferrers(context, view.referrers) };
};
