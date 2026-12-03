import { createDefinitionIndex, isModelDefinition } from '@shapio/schema';
import type { Kysely, Transaction } from 'kysely';
import type { DB } from '../../db/types.js';
import { principalForSite } from '../../permissions/sites.js';
import type { PermissionEvaluator, Principal } from '../../permissions/types.js';
import * as entriesRepository from '../../repositories/entries.js';
import { homeChangeUnattended, homeForbidden, homeInUse, type HomeInUseCount } from '../errors.js';
import type { ScopedDefinition } from '../scopedValidation.js';

type Executor = Kysely<DB> | Transaction<DB>;

/**
 * Where a model's entries live (plan shared-content, D1): the home of its family's root, which is the only
 * definition that stores one. Anything that moves a model into, out of, or between homed families (its own
 * home, its root's, or an `extends` change) moves where its entries are read from, so every such change is
 * checked here, whatever path it came through.
 */

/** A model whose effective home changes; `from` null for a model that was not active. */
export type HomeChange = { modelId: string; from: string | null; to: string | null };

/** The effective home of every collection and singleton of a schema (null: entries per workspace). */
export const effectiveHomesOf = (definitions: readonly ScopedDefinition[]): Map<string, string | null> => {
  const byId = new Map(definitions.map((entry) => [entry.definition.id, entry]));
  const index = createDefinitionIndex(definitions.map((entry) => entry.definition));
  return new Map(
    definitions.flatMap(({ definition }) => {
      if (!isModelDefinition(definition)) {
        return [];
      }
      const root = byId.get(index.rootOf(definition.id));
      const home = root && isModelDefinition(root.definition) ? (root.homeSiteId ?? null) : null;
      return [[definition.id, home] as const];
    }),
  );
};

/**
 * The models whose effective home differs between the active schema and the proposed one. A model new to
 * the instance (`isNew`) has no entries and is left out; a deleted one counts as leaving its home.
 */
export const homeChangesOf = (
  active: readonly ScopedDefinition[],
  proposed: readonly ScopedDefinition[],
  isNew: (modelId: string) => boolean,
): HomeChange[] => {
  const before = effectiveHomesOf(active);
  const after = effectiveHomesOf(proposed);
  const changes: HomeChange[] = [];
  for (const [modelId, to] of after) {
    const from = before.get(modelId) ?? null;
    if (from !== to && !isNew(modelId)) {
      changes.push({ modelId, from, to });
    }
  }
  for (const [modelId, from] of before) {
    if (!after.has(modelId) && from !== null) {
      changes.push({ modelId, from, to: null });
    }
  }
  return changes;
};

const withKeys = (
  rows: ReadonlyArray<{ site_id: string; count: number | string | bigint }>,
  siteKeys: ReadonlyMap<string, string>,
): HomeInUseCount[] =>
  rows.map((row) => ({
    siteId: row.site_id,
    key: siteKeys.get(row.site_id) ?? null,
    entries: Number(row.count),
  }));

/** One count per workspace, in workspace ID order. */
const mergeBySite = (counts: readonly HomeInUseCount[]): HomeInUseCount[] => {
  const bySite = new Map<string, HomeInUseCount>();
  for (const count of counts) {
    const seen = bySite.get(count.siteId);
    bySite.set(count.siteId, seen ? { ...seen, entries: seen.entries + count.entries } : count);
  }
  return [...bySite.values()].sort((a, b) => (a.siteId < b.siteId ? -1 : a.siteId > b.siteId ? 1 : 0));
};

export type HomeCheckReport = {
  siteKeys: ReadonlyMap<string, string>;
  /** Per-workspace detail, only for callers who see every workspace (`seesEverySite`). */
  detailed: boolean;
};

/**
 * Entries never move, so a model can only get a home (or a new one) while no other workspace holds a live
 * entry of it, and can only lose one while no entry of another workspace links to its entries in the old
 * home (those links would go dark). A deleted model is not checked: relations to it already refuse the
 * delete. Throws `HOME_IN_USE` with the totals (and the workspaces, for `detailed`).
 */
export const assertHomeChangesAllowed = async (
  executor: Executor,
  changes: readonly HomeChange[],
  report: HomeCheckReport,
  /** Models deleted by the change (not checked). */
  deleted: ReadonlySet<string> = new Set(),
): Promise<void> => {
  const elsewhere: HomeInUseCount[] = [];
  for (const { modelId, to } of changes) {
    if (to !== null) {
      elsewhere.push(
        ...withKeys(await entriesRepository.countBySiteOutside(modelId, to, executor), report.siteKeys),
      );
    }
  }
  if (elsewhere.length > 0) {
    throw homeInUse('entriesElsewhere', mergeBySite(elsewhere), report.detailed);
  }
  const leaving = new Map<string, string[]>();
  for (const { modelId, from, to } of changes) {
    if (from !== null && to === null && !deleted.has(modelId)) {
      leaving.set(from, [...(leaving.get(from) ?? []), modelId]);
    }
  }
  const linking: HomeInUseCount[] = [];
  for (const [home, modelIds] of [...leaving].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    linking.push(
      ...withKeys(
        await entriesRepository.countLinkersBySiteOutside(modelIds, home, executor),
        report.siteKeys,
      ),
    );
  }
  if (linking.length > 0) {
    throw homeInUse('linkedFromElsewhere', mergeBySite(linking), report.detailed);
  }
};

/**
 * The caller must be allowed to read and publish each model in the workspace a change concerns, evaluated as
 * a request in that workspace would be: the new home when a model gets one (its published entries become
 * every workspace's), the old home when it loses it. Without an evaluator only the system may change a home
 * (fail closed). Throws 403 `HOME_FORBIDDEN`.
 */
export const assertMayChangeHomes = async (
  actor: Principal,
  permissions: PermissionEvaluator | undefined,
  changes: readonly HomeChange[],
  executor?: Executor,
): Promise<void> => {
  if (changes.length === 0 || actor.kind === 'system') {
    return;
  }
  if (!permissions) {
    // Only the content type editor passes an evaluator: schema apply and change sets never move a home.
    throw homeChangeUnattended('syncOrChangeSet');
  }
  for (const { modelId, from, to } of changes) {
    const siteId = to ?? from;
    if (siteId === null) {
      continue;
    }
    let principal: Principal;
    try {
      principal = principalForSite(actor, siteId);
    } catch {
      // A credential of another workspace (SITE_MISMATCH) has no rights there.
      throw homeForbidden();
    }
    for (const action of ['read', 'publish'] as const) {
      if (!(await permissions.evaluate(principal, { action, modelId }, executor)).allowed) {
        throw homeForbidden();
      }
    }
  }
};

/** Every home a change touches (new and former), so each gets a forced fan-out; sorted. */
export const homesTouchedBy = (changes: readonly HomeChange[]): string[] =>
  [
    ...new Set(changes.flatMap(({ from, to }) => [from, to].filter((home): home is string => home !== null))),
  ].sort();
