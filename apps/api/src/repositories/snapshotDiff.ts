import type { Kysely, RawBuilder, SqlBool, Transaction } from 'kysely';
import { db } from '../db/index.js';
import { selectSnapshotDiffRows, type SnapshotDiffArm } from '../db/snapshotDiffQuery.js';
import type { DB } from '../db/types.js';

type Executor = Kysely<DB> | Transaction<DB>;

export type { SnapshotDiffArm };

/**
 * The snapshot diff (plan developer-face §5) of one site's ledger: which of its (entry, locale) pairs serve different live content at
 * publication sequence `to` than at `from`, in one query over `publication_log` (db/snapshotDiffQuery.ts).
 *
 * Candidates are the pairs whose live period opened (`from_seq`) or closed (`to_seq`) in `(from, to]`; only
 * those can differ. For each, the revision live at `from` and at `to` is "the row whose period contains
 * the sequence number" (`from_seq <= N and (to_seq is null or to_seq > N)`), the same rule `?snapshot=N`
 * reads with (content/compiler/compile.ts). Classification:
 *
 * | live at `from` | live at `to`       | change        |
 * |----------------|--------------------|---------------|
 * | no             | yes                | `published`   |
 * | yes            | no                 | `unpublished` |
 * | yes (R1)       | yes (R2, R2 ≠ R1)  | `updated`     |
 * | yes (R)        | yes (same R)       | dropped       |
 * | no             | no                 | dropped       |
 *
 * Entries are returned in entry-ID order with their changed locales grouped, paginated by keyset on the
 * entry ID (`after`). A page holds at most `limit` entries; `nextAfter` is set when more follow.
 *
 * Entry deletion closes the entry's live periods (it reads as `unpublished`); locale deletion removes that
 * locale's rows (history is rewritten, so a later diff no longer mentions the locale).
 *
 * Shared entries (plan shared-content, D3): a reading workspace's diff also covers its homes' logs, between the
 * home numbers its two ends are linked to (`homeArms`, built by `services/snapshotChanges.ts`); one query, one
 * keyset over the union.
 */
export type SnapshotChangeKind = 'published' | 'updated' | 'unpublished';

export type SnapshotLocaleChange = {
  locale: string;
  change: SnapshotChangeKind;
  /** The revision live at `from` (null when the locale was not live then). */
  fromRevisionId: string | null;
  /** The revision live at `to` (null when the locale is not live then). */
  toRevisionId: string | null;
};

export type SnapshotEntryChange = {
  entryId: string;
  modelId: string;
  /** The workspace the entry lives in: the diffed one, or a home of shared entries. */
  siteId: string;
  locales: SnapshotLocaleChange[];
};

export type SnapshotDiffQuery = {
  /** The site whose ledger is diffed (snapshot numbers are per site). */
  siteId: string;
  from: number;
  to: number;
  /** Keyset cursor: only entries with an ID greater than this. */
  after?: string | undefined;
  /** Entries per page (the caller bounds it). */
  limit: number;
  /** Only these models (the ones the caller may read); null = every model. */
  modelIds: readonly string[] | null;
  /**
   * A compiled row filter over the `entries` row aliased `e` (content/compiler/policy.ts
   * `compileRowFilter`). It reads the entry as it is now, which for a diff ending at the current snapshot
   * is the state at `to`.
   */
  rowFilter?: RawBuilder<unknown> | null;
  /** Home workspaces' logs diffed with the site's own (shared entries); none when absent. */
  homeArms?: readonly SnapshotDiffArm[];
};

export type SnapshotDiffPage = { items: SnapshotEntryChange[]; nextAfter: string | null };

export const listChanges = async (
  query: SnapshotDiffQuery,
  executor: Executor = db,
): Promise<SnapshotDiffPage> => {
  const own: SnapshotDiffArm[] =
    query.to <= query.from || (query.modelIds !== null && query.modelIds.length === 0)
      ? []
      : [{ siteId: query.siteId, from: query.from, to: query.to, modelIds: query.modelIds }];
  const arms = [
    ...own,
    ...(query.homeArms ?? []).filter(
      (arm) => arm.from !== arm.to && (arm.modelIds === null || arm.modelIds.length > 0),
    ),
  ];
  if (arms.length === 0) {
    return { items: [], nextAfter: null };
  }
  const rows = await selectSnapshotDiffRows(
    { arms, after: query.after, rowFilter: query.rowFilter ?? null, maxRows: query.limit + 1 },
    executor,
  );
  const page = rows.slice(0, query.limit);
  return {
    items: page.map((row) => ({
      entryId: row.entry_id,
      modelId: row.model_id,
      siteId: row.site_id,
      locales: row.locales,
    })),
    nextAfter: rows.length > query.limit ? (page.at(-1)?.entry_id ?? null) : null,
  };
};

/**
 * The home workspace of each of these family roots at each of these schema versions (plan shared-content,
 * D3), from the activation history: per version, the root's latest `schema_activations` row at or below it.
 * Roots without a home then are absent. Child kinds take their root's home.
 */
export const homesAtVersions = async (
  rootIds: readonly string[],
  versions: readonly number[],
  executor: Executor = db,
): Promise<Map<number, Map<string, string>>> => {
  const result = new Map<number, Map<string, string>>();
  for (const version of new Set(versions)) {
    const homes = new Map<string, string>();
    result.set(version, homes);
    if (rootIds.length === 0) {
      continue;
    }
    const rows = await executor
      .selectFrom('schema_activations as activation')
      .innerJoin(
        (eb) =>
          eb
            .selectFrom('schema_activations')
            .select((inner) => ['model_id', inner.fn.max('schema_version').as('schema_version')])
            .where('schema_version', '<=', version)
            .where('model_id', 'in', [...new Set(rootIds)])
            .groupBy('model_id')
            .as('latest'),
        (join) =>
          join
            .onRef('latest.model_id', '=', 'activation.model_id')
            .onRef('latest.schema_version', '=', 'activation.schema_version'),
      )
      .select(['activation.model_id', 'activation.home_site_id'])
      .where('activation.home_site_id', 'is not', null)
      .execute();
    for (const row of rows) {
      if (row.home_site_id !== null) {
        homes.set(row.model_id, row.home_site_id);
      }
    }
  }
  return result;
};

/**
 * The schema version recorded for each publication sequence number in the `publication_snapshots`
 * ledger; numbers without a ledger row (snapshot 0, rows from before the ledger) are absent.
 */
export const schemaVersionsAt = async (
  siteId: string,
  seqs: readonly number[],
  executor: Executor = db,
): Promise<Map<number, number | null>> => {
  if (seqs.length === 0) {
    return new Map();
  }
  const rows = await executor
    .selectFrom('publication_snapshots')
    .select(['seq', 'schema_version'])
    .where('site_id', '=', siteId)
    .where(
      'seq',
      'in',
      seqs.map((seq) => String(seq)),
    )
    .execute();
  return new Map(rows.map((row) => [Number(row.seq), row.schema_version]));
};

/** When the site's snapshot `seq` was created, from the ledger (undefined without a ledger row). */
export const snapshotCreatedAt = async (
  siteId: string,
  seq: number,
  executor: Executor = db,
): Promise<Date | undefined> =>
  (
    await executor
      .selectFrom('publication_snapshots')
      .select('created_at')
      .where('site_id', '=', siteId)
      .where('seq', '=', String(seq))
      .executeTakeFirst()
  )?.created_at;

export type RecentWindowQuery = {
  siteId: string;
  /** The window ends here; only periods live at `to` count. */
  to: number;
  /** How many entries the window must hold. */
  count: number;
  /** Only these models (the ones the caller may read). */
  modelIds: readonly string[];
  /** A compiled row filter over the `entries` row aliased `e`, as for `listChanges`. */
  rowFilter?: RawBuilder<unknown> | null;
};

/**
 * Where a diff ending at `to` must start to cover the last `count` entries that went live or were updated
 * (by the snapshot their live revision opened at), counting only entries in the given models that pass the
 * row filter and are still live at `to`. 0 when fewer than `count` exist, so the diff covers everything.
 * Schema-only snapshots open no period, so they never use up the window.
 */
export const recentWindowStart = async (
  query: RecentWindowQuery,
  executor: Executor = db,
): Promise<number> => {
  if (query.modelIds.length === 0) {
    return 0;
  }
  const to = String(query.to);
  const rowFilter = query.rowFilter?.$castTo<SqlBool>();
  const rows = await executor
    .selectFrom('publication_log as p')
    .innerJoin('entries as e', 'e.id', 'p.entry_id')
    .select((eb) => ['p.entry_id', eb.fn.max('p.from_seq').as('last_seq')])
    .where('p.site_id', '=', query.siteId)
    .where('p.model_id', 'in', query.modelIds)
    .where('p.from_seq', '<=', to)
    .where((eb) => eb.or([eb('p.to_seq', 'is', null), eb('p.to_seq', '>', to)]))
    .$call((qb) => (rowFilter ? qb.where(rowFilter) : qb))
    .groupBy('p.entry_id')
    .orderBy('last_seq', 'desc')
    .limit(query.count)
    .execute();
  if (rows.length < query.count) {
    return 0;
  }
  return Math.max(0, Math.min(...rows.map((row) => Number(row.last_seq))) - 1);
};
