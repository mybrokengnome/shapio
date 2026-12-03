import { sql, type RawBuilder } from 'kysely';
import { modelIdMatches } from './modelMatch.js';
import type { SnapshotArm, SnapshotSource } from './types.js';

/**
 * Published revisions of a model (or a family) of one workspace as of its sequence (a `snapshotCte` arm, relation
 * targets), on MySQL and SQLite. PostgreSQL's (`postgres.ts`) casts its parameters and adds `filter_data`.
 */
export const snapshotRows = ({ siteId, modelIds, seq }: SnapshotArm): RawBuilder<unknown> => sql`
    select pl.entry_id, pl.site_id, pl.model_id, pl.locale, 'published' as state, r.data, 0 as version,
      r.id as revision_id, pl.published_at as updated_at, null as autosaved_at,
      en.created_at as entry_created_at
    from publication_log pl
    join content_revisions r on r.id = pl.revision_id
    join entries en on en.id = pl.entry_id
    where pl.site_id = ${siteId} and ${modelIdMatches(sql`pl.model_id`, modelIds)}
      and pl.from_seq <= ${seq}
      and (pl.to_seq is null or pl.to_seq > ${seq})`;

/**
 * `with <name> as (…)` over a dialect's snapshot rows, one `union all` arm per (workspace, sequence): the CTE a
 * snapshot read selects from.
 */
export const snapshotCteOf =
  (rows: (arm: SnapshotArm) => RawBuilder<unknown>) =>
  (source: SnapshotSource): RawBuilder<unknown> =>
    sql`with ${sql.id(source.name)} as (${sql.join(
      source.arms.map(rows),
      sql`
    union all`,
    )}
  ) `;
