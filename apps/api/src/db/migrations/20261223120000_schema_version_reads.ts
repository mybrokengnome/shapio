import { sql, type Kysely } from 'kysely';

/**
 * `schema_version_reads`: per day, workspace, reader and schema version, how many requests were served at a
 * version the request named or its token's pin, and when the last one was. `token_reads.last_schema_version`
 * keeps only a reader's latest version of the day; this keeps every version it used, so an older version
 * that is still read never looks unused. Pruned with the other usage counters (USAGE_RETENTION_DAYS).
 *
 * Backfill: each `token_reads` day that recorded a version becomes one row at that version with `reads = 1`
 * (that day saw at least one such request; the true count was never kept). SQLite and MySQL have their own
 * twins.
 */
export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`
    create table schema_version_reads (
      day date not null,
      site_id uuid not null constraint schema_version_reads_site_fk references sites (id) on delete cascade,
      principal_key text not null,
      schema_version integer not null,
      reads bigint not null default 0,
      last_read_at timestamptz not null,
      constraint schema_version_reads_pkey primary key (day, site_id, principal_key, schema_version)
    )
  `.execute(db);
  await sql`
    create index schema_version_reads_site_idx on schema_version_reads (site_id, schema_version)
  `.execute(db);
  await sql`
    insert into schema_version_reads (day, site_id, principal_key, schema_version, reads, last_read_at)
    select day, site_id, principal_key, last_schema_version, 1, last_read_at
    from token_reads
    where last_schema_version is not null
  `.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`drop table schema_version_reads`.execute(db);
};
