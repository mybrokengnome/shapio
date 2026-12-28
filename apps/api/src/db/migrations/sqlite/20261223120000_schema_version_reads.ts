import { sql, type Kysely } from 'kysely';

/** SQLite twin of `../20261223120000_schema_version_reads.ts`. */
export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`create table "schema_version_reads" (
    "day" text_date not null,
    "site_id" text_uuid not null,
    "principal_key" text not null,
    "schema_version" integer not null,
    "reads" bigint not null default 0,
    "last_read_at" text_timestamptz not null,
    constraint "schema_version_reads_site_fk" foreign key (site_id) references sites (id) on delete cascade,
    constraint "schema_version_reads_pkey" primary key (day, site_id, principal_key, schema_version)
  )`.execute(db);
  await sql`
    create index "schema_version_reads_site_idx" on "schema_version_reads" (site_id, schema_version)
  `.execute(db);
  await sql`
    insert into "schema_version_reads" (day, site_id, principal_key, schema_version, reads, last_read_at)
    select day, site_id, principal_key, last_schema_version, 1, last_read_at
    from "token_reads"
    where last_schema_version is not null
  `.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`drop table "schema_version_reads"`.execute(db);
};
