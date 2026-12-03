import { sql, type Kysely } from 'kysely';
import { executeIdempotentDdl } from '../../ddl.js';
import type { DB } from '../../types.js';
import { CHANGED_EVENT, FAN_OUT_JOB_TYPE } from '../20261204120000_shared_entries.js';

/**
 * MySQL twin of `../20261204120000_shared_entries.ts`. The index on `models.home_site_id` is created before
 * its foreign key, which then uses it (as `models_site_scope` does). MySQL commits each DDL statement on its
 * own, so every statement of `up` is guarded (`if not exists`, `executeIdempotentDdl`) and running it again
 * finishes the work. Webhook events are a JSON array.
 */
const UUID = sql.raw('char(36) character set ascii collate ascii_general_ci');

/** The DDL helper takes the app's typed handle; a migration's is untyped. */
const ddlDb = (db: Kysely<unknown>) => db as unknown as Kysely<DB>;

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await executeIdempotentDdl(ddlDb(db), sql`alter table \`models\` add column \`home_site_id\` ${UUID}`);
  await executeIdempotentDdl(
    ddlDb(db),
    sql`create index \`models_home_site_idx\` on \`models\` (\`home_site_id\`)`,
  );
  // A duplicate foreign key name is not among the errors `executeIdempotentDdl` treats as done.
  const { rows } = await sql<{ count: number | string }>`
    select count(*) as count from information_schema.table_constraints
    where constraint_schema = database() and table_name = 'models'
      and constraint_name = 'models_home_site_id_fkey'
  `.execute(db);
  if (Number(rows[0]?.count ?? 0) === 0) {
    await sql`alter table \`models\` add constraint \`models_home_site_id_fkey\`
      foreign key (\`home_site_id\`) references \`sites\` (\`id\`)`.execute(db);
  }
  await executeIdempotentDdl(
    ddlDb(db),
    sql`alter table \`schema_activations\` add column \`home_site_id\` ${UUID}`,
  );
  await sql`
    create table if not exists \`shared_content_links\` (
      \`site_id\` ${UUID} not null,
      \`seq\` bigint not null,
      \`home_site_id\` ${UUID} not null,
      \`home_seq\` bigint not null,
      \`created_at\` datetime(6) not null default current_timestamp(6),
      constraint \`shared_content_links_pkey\` primary key (\`site_id\`, \`home_site_id\`, \`seq\`),
      constraint \`shared_content_links_snapshot_uq\` unique (\`site_id\`, \`seq\`),
      constraint \`shared_content_links_site_id_fkey\` foreign key (\`site_id\`)
        references \`sites\` (\`id\`) on delete cascade,
      constraint \`shared_content_links_snapshot_fkey\` foreign key (\`site_id\`, \`seq\`)
        references \`publication_snapshots\` (\`site_id\`, \`seq\`) on delete cascade
    )
  `.execute(db);
  await sql`
    create table if not exists \`shared_fanout_state\` (
      \`home_site_id\` ${UUID} not null,
      \`requested_seq\` bigint not null default 0,
      \`linked_seq\` bigint not null default 0,
      \`force\` tinyint(1) not null default 0,
      \`updated_at\` datetime(6) not null default current_timestamp(6),
      constraint \`shared_fanout_state_pkey\` primary key (\`home_site_id\`),
      constraint \`shared_fanout_state_home_site_id_fkey\` foreign key (\`home_site_id\`)
        references \`sites\` (\`id\`) on delete cascade
    )
  `.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`delete from \`jobs\` where \`type\` = ${FAN_OUT_JOB_TYPE}`.execute(db);
  await sql`
    update \`webhooks\` set \`events\` = (
      select coalesce(json_arrayagg(j.e), json_array())
      from json_table(\`webhooks\`.\`events\`, '$[*]' columns (e varchar(255) path '$')) as j
      where j.e <> ${CHANGED_EVENT}
    )
    where json_contains(\`events\`, json_quote(${CHANGED_EVENT}))
  `.execute(db);
  await sql`drop table if exists \`shared_fanout_state\``.execute(db);
  await sql`drop table if exists \`shared_content_links\``.execute(db);
  await sql`alter table \`schema_activations\` drop column \`home_site_id\``.execute(db);
  await sql`alter table \`models\` drop foreign key \`models_home_site_id_fkey\``.execute(db);
  await sql`drop index \`models_home_site_idx\` on \`models\``.execute(db);
  await sql`alter table \`models\` drop column \`home_site_id\``.execute(db);
};
