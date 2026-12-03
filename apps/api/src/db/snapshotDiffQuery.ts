import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import { isMysql, isSqlite } from './dialect.js';
import { mysqlJsonArrayOf } from './sql/values.js';
import type { DB } from './types.js';

/**
 * The snapshot diff query over `publication_log` (PostgreSQL-specific SQL lives in `db/`, the content
 * compiler and migrations; CONTRIBUTING.md). repositories/snapshotDiff.ts is its typed wrapper and documents the
 * classification. Rows come back in entry-ID order, at most `maxRows` of them, with each entry's changed
 * locales aggregated as JSON.
 */
type Executor = Kysely<DB> | Transaction<DB>;

export type SnapshotDiffLocaleRow = {
  locale: string;
  change: 'published' | 'updated' | 'unpublished';
  fromRevisionId: string | null;
  toRevisionId: string | null;
};

export type SnapshotDiffRow = {
  entry_id: string;
  model_id: string;
  /** The workspace whose log the entry's changes come from (a home's, for shared entries). */
  site_id: string;
  locales: SnapshotDiffLocaleRow[];
};

/**
 * One workspace's log diffed between two of its numbers, for some models. `from` or `to` may be 0, which
 * reads as "nothing live" (numbers start at 1): a shared type whose home changed between the two ends lists
 * the old home's entries as unpublished (`to` 0) and the new home's as published (`from` 0). `from` may also be
 * greater than `to` only in that form.
 */
export type SnapshotDiffArm = {
  siteId: string;
  from: number;
  to: number;
  /** Only these models; null = every model. */
  modelIds: readonly string[] | null;
};

export type SnapshotDiffParams = {
  /** The logs to diff (snapshot numbers are per workspace); an entry belongs to one workspace, so one arm. */
  arms: readonly SnapshotDiffArm[];
  /** Keyset cursor: only entries with a greater ID. */
  after: string | undefined;
  /** The reading workspace: rows from its own log take `rowFilter`, rows from a home's log `homeRowFilter`. */
  siteId: string;
  /** A compiled condition over the `entries` row aliased `e`, for the workspace's own rows. */
  rowFilter: RawBuilder<unknown> | null;
  /** The same for rows read from a home's log (compiled for a principal that owns nothing there). */
  homeRowFilter: RawBuilder<unknown> | null;
  maxRows: number;
};

/**
 * The dialect's spelling of the few typed pieces (PostgreSQL casts, arrays and `jsonb_agg`; SQLite binds
 * plain values, expands the model list with `json_each` and aggregates with `json_group_array`, whose text
 * result is parsed here).
 */
type DiffDialect = {
  uuid: (value: string) => RawBuilder<unknown>;
  seq: (value: number) => RawBuilder<unknown>;
  inModels: (modelIds: readonly string[]) => RawBuilder<unknown>;
  /** `a <op> b`: the two revision IDs differ (nulls compare as values). */
  distinct: (a: RawBuilder<unknown>, b: RawBuilder<unknown>) => RawBuilder<unknown>;
  /** The JSON objects of a group as an array ordered by locale. */
  aggregate: (object: RawBuilder<unknown>) => RawBuilder<unknown>;
  object: RawBuilder<unknown>;
  /** The classification column's name (`change` is reserved on MySQL). */
  change: RawBuilder<unknown>;
};

const POSTGRES: DiffDialect = {
  uuid: (value: string) => sql`${value}::uuid`,
  seq: (value: number) => sql`${value}::bigint`,
  inModels: (modelIds: readonly string[]) => sql`pl.model_id = any(${[...modelIds]}::uuid[])`,
  distinct: (a, b) => sql`${a} is distinct from ${b}`,
  aggregate: (object) => sql`jsonb_agg(
        ${object}
        order by ch.locale
      )`,
  object: sql`jsonb_build_object`,
  change: sql`change`,
};

const SQLITE: DiffDialect = {
  uuid: (value) => sql`${value.toLowerCase()}`,
  seq: (value) => sql`${value}`,
  inModels: (modelIds) => sql`pl.model_id in (select value from json_each(${JSON.stringify(modelIds)}))`,
  distinct: (a, b) => sql`${a} is not ${b}`,
  aggregate: (object) => sql`json_group_array(
        ${object}
        order by ch.locale
      )`,
  object: sql`json_object`,
  change: sql`change`,
};

/** MySQL: `<=>` is null-safe equality; JSON_ARRAYAGG takes no ORDER BY (`mysqlJsonArrayOf`). */
const MYSQL: DiffDialect = {
  uuid: (value) => sql`${value.toLowerCase()}`,
  seq: (value) => sql`${value}`,
  inModels: (modelIds) =>
    modelIds.length === 0 ? sql`false` : sql`pl.model_id in (${sql.join([...modelIds])})`,
  distinct: (a, b) => sql`not (${a} <=> ${b})`,
  aggregate: (object) => mysqlJsonArrayOf(sql`${object} order by ch.locale`),
  object: sql`json_object`,
  change: sql`\`change\``,
};

const modelCondition = (dialect: DiffDialect, modelIds: readonly string[] | null) =>
  modelIds === null ? sql`true` : dialect.inModels(modelIds);

const afterCondition = (dialect: DiffDialect, after: string | undefined) =>
  after === undefined ? sql`true` : sql`pl.entry_id > ${dialect.uuid(after)}`;

/**
 * The pairs of one arm that can differ: their live period opened or closed between the two ends. Two selects,
 * so each uses its own index (`(site_id, model_id, from_seq)` and `(site_id, to_seq)`). Each row carries its
 * arm's workspace and ends, which the later steps read.
 */
const armCandidates = (dialect: DiffDialect, arm: SnapshotDiffArm, after: string | undefined) => {
  const low = dialect.seq(Math.min(arm.from, arm.to));
  const high = dialect.seq(Math.max(arm.from, arm.to));
  const scope = sql`pl.site_id = ${dialect.uuid(arm.siteId)} and ${modelCondition(dialect, arm.modelIds)}
    and ${afterCondition(dialect, after)}`;
  const columns = sql`pl.entry_id, pl.locale, ${dialect.uuid(arm.siteId)} as site_id,
    ${dialect.seq(arm.from)} as arm_from, ${dialect.seq(arm.to)} as arm_to,
    ${dialect.seq(Math.max(arm.from, arm.to))} as arm_high`;
  return sql`select ${columns} from publication_log pl
      where pl.from_seq > ${low} and pl.from_seq <= ${high} and ${scope}
      union
      select ${columns} from publication_log pl
      where pl.to_seq > ${low} and pl.to_seq <= ${high} and ${scope}`;
};

/** The revision of (entry, locale) live at the candidate's `end` column, as a lateral subquery over `c`. */
const liveAt = (end: RawBuilder<unknown>) => sql`(
  select p.revision_id from publication_log p
  where p.site_id = c.site_id and p.entry_id = c.entry_id and p.locale = c.locale
    and p.from_seq <= ${end} and (p.to_seq is null or p.to_seq > ${end})
  order by p.from_seq desc
  limit 1
)`;

/**
 * The model the entry had in the publication log as of its arm's later end (its latest period starting by
 * then): an entry that changed kind (plan polymorphic-types) is reported under the kind it was published as,
 * not under `entries.model_id`, its kind now.
 */
const modelAt = sql`(
  select p.model_id from publication_log p
  where p.site_id = g.site_id and p.entry_id = g.entry_id and p.from_seq <= g.arm_high
  order by p.from_seq desc
  limit 1
)`;

export const selectSnapshotDiffRows = async (
  params: SnapshotDiffParams,
  executor: Executor,
): Promise<SnapshotDiffRow[]> => {
  if (params.arms.length === 0) {
    return [];
  }
  const dialect = isMysql() ? MYSQL : isSqlite() ? SQLITE : POSTGRES;
  const candidates = sql.join(
    params.arms.map((arm) => armCandidates(dialect, arm, params.after)),
    sql`
      union
      `,
  );
  const result = await sql<SnapshotDiffRow>`
    with candidates as (
      ${candidates}
    ),
    states as (
      select c.entry_id, c.locale, c.site_id, c.arm_high, ${liveAt(sql`c.arm_from`)} as from_revision_id,
        ${liveAt(sql`c.arm_to`)} as to_revision_id
      from candidates c
    ),
    changes as (
      select s.*,
        case
          when s.from_revision_id is null then 'published'
          when s.to_revision_id is null then 'unpublished'
          else 'updated'
        end as ${dialect.change}
      from states s
      where ${dialect.distinct(sql`s.from_revision_id`, sql`s.to_revision_id`)}
    )
    select g.entry_id, g.site_id, ${modelAt} as model_id, g.locales
    from (
      select ch.entry_id, ch.site_id, ch.arm_high,
        ${dialect.aggregate(sql`${dialect.object}(
            'locale', ch.locale,
            'change', ch.${dialect.change},
            'fromRevisionId', ch.from_revision_id,
            'toRevisionId', ch.to_revision_id
          )`)} as locales
      from changes ch
      join entries e on e.id = ch.entry_id
      where (ch.site_id = ${dialect.uuid(params.siteId)} and ${params.rowFilter ?? sql`true`})
        or (ch.site_id <> ${dialect.uuid(params.siteId)} and ${params.homeRowFilter ?? sql`true`})
      group by ch.entry_id, ch.site_id, ch.arm_high
      order by ch.entry_id
      limit ${params.maxRows}
    ) g
    order by g.entry_id
  `.execute(executor);
  return result.rows.map((row) =>
    typeof row.locales === 'string'
      ? { ...row, locales: JSON.parse(row.locales) as SnapshotDiffLocaleRow[] }
      : row,
  );
};
