import { sql, type Kysely } from 'kysely';
import { executeIdempotentDdl } from '../../ddl.js';
import type { DB } from '../../types.js';
import {
  EXPORT_ACTION,
  PROMOTION_STATUSES,
  PULL_JOB_TYPE,
  PULLED_EVENT,
  UNSHIPPED_STATUSES,
} from '../20261203120000_environments_and_promotions.js';

/**
 * MySQL twin of `../20261203120000_environments_and_promotions.ts`. A unique key cannot hold a text column,
 * so `promotion_key` is a varchar and the environment name a varchar under its case-insensitive functional key
 * (the media_folders_sibling_name_uq pattern). MySQL commits each DDL statement on its own, so every statement
 * of `up` is guarded (`if not exists`, `executeIdempotentDdl`) and running it again finishes the work. Webhook
 * events are a JSON array.
 */
const UUID = sql.raw('char(36) character set ascii collate ascii_general_ci');

/** The DDL helper takes the app's typed handle; a migration's is untyped. */
const ddlDb = (db: Kysely<unknown>) => db as unknown as Kysely<DB>;

const statusList = () => sql.join(PROMOTION_STATUSES.map((status) => sql.lit(status)));
const unshipped = () => sql.join(UNSHIPPED_STATUSES.map((status) => sql.lit(status)));

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`
    create table if not exists \`environments\` (
      \`id\` ${UUID} not null default (uuid()),
      \`site_id\` ${UUID} not null,
      \`name\` varchar(255) not null,
      \`position\` int not null default 0,
      \`url\` longtext not null,
      \`upstream_site_key\` longtext not null,
      \`secrets_encrypted\` longtext not null,
      \`secret_env_refs\` json not null default (json_object()),
      \`allow_private_network\` tinyint(1) not null default 0,
      \`enabled\` tinyint(1) not null default 1,
      \`created_by\` ${UUID},
      \`created_at\` datetime(6) not null default current_timestamp(6),
      \`updated_at\` datetime(6) not null default current_timestamp(6),
      \`version\` int not null default 1,
      constraint \`environments_pkey\` primary key (\`id\`),
      constraint \`environments_site_id_fkey\` foreign key (\`site_id\`)
        references \`sites\` (\`id\`) on delete cascade,
      constraint \`environments_name_check\`
        check (((char_length(\`name\`) >= 1) AND (char_length(\`name\`) <= 100))),
      constraint \`environments_url_check\` check (((char_length(\`url\`) >= 1) AND (char_length(\`url\`) <= 2048))),
      constraint \`environments_upstream_site_key_check\`
        check (((char_length(\`upstream_site_key\`) >= 1) AND (char_length(\`upstream_site_key\`) <= 64)))
    )
  `.execute(db);
  await executeIdempotentDdl(
    ddlDb(db),
    sql`create unique index \`environments_site_name_uq\` on \`environments\` (\`site_id\`, (lower(\`name\`)))`,
  );
  await sql`
    create table if not exists \`promotions\` (
      \`id\` ${UUID} not null default (uuid()),
      \`site_id\` ${UUID} not null,
      \`environment_id\` ${UUID},
      \`environment_name\` longtext not null,
      \`upstream_change_set_id\` ${UUID} not null,
      \`upstream_title\` longtext not null,
      \`status\` varchar(64) not null default 'queued',
      \`overwrite\` json not null default (json_array()),
      \`plan\` json,
      \`error\` json,
      \`change_set_id\` ${UUID},
      \`media_written\` json not null default (json_array()),
      \`requested_by\` ${UUID},
      \`requested_by_token\` ${UUID},
      \`job_id\` ${UUID},
      \`created_at\` datetime(6) not null default current_timestamp(6),
      \`updated_at\` datetime(6) not null default current_timestamp(6),
      \`finished_at\` datetime(6),
      constraint \`promotions_pkey\` primary key (\`id\`),
      constraint \`promotions_site_id_fkey\` foreign key (\`site_id\`)
        references \`sites\` (\`id\`) on delete cascade,
      constraint \`promotions_environment_id_fkey\` foreign key (\`environment_id\`)
        references \`environments\` (\`id\`) on delete set null,
      constraint \`promotions_change_set_id_fkey\` foreign key (\`change_set_id\`)
        references \`change_sets\` (\`id\`) on delete set null,
      constraint \`promotions_status_check\` check ((\`status\` in (${statusList()})))
    )
  `.execute(db);
  await executeIdempotentDdl(
    ddlDb(db),
    sql`create index \`promotions_site_created_idx\` on \`promotions\` (\`site_id\`, \`created_at\`)`,
  );
  await executeIdempotentDdl(
    ddlDb(db),
    sql`create index \`promotions_environment_created_idx\` on \`promotions\` (\`environment_id\`, \`created_at\`)`,
  );
  await executeIdempotentDdl(ddlDb(db), sql`alter table \`change_sets\` add column \`promoted_from\` json`);
  await executeIdempotentDdl(
    ddlDb(db),
    sql`alter table \`change_sets\` add column \`promotion_key\` varchar(255)`,
  );
  await executeIdempotentDdl(
    ddlDb(db),
    sql`create unique index \`change_sets_promotion_key_uq\` on \`change_sets\` (\`site_id\`, \`promotion_key\`)`,
  );
  await executeIdempotentDdl(ddlDb(db), sql`alter table \`change_set_items\` add column \`promotion\` json`);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`delete from \`jobs\` where \`type\` = ${PULL_JOB_TYPE}`.execute(db);
  await sql`
    delete from \`schema_drafts\` where \`change_set_id\` in (
      select \`id\` from \`change_sets\` where \`promoted_from\` is not null and \`status\` in (${unshipped()})
    )
  `.execute(db);
  await sql`
    update \`change_sets\` set \`status\` = 'discarded', \`schedule_job_id\` = null, \`scheduled_for\` = null
    where \`promoted_from\` is not null and \`status\` in (${unshipped()})
  `.execute(db);
  await sql`
    delete from \`entries\`
    where \`id\` in (
      select i.\`entry_id\` from \`change_set_items\` i join \`change_sets\` s on s.\`id\` = i.\`change_set_id\`
      where s.\`promoted_from\` is not null and s.\`status\` = 'discarded' and i.\`entry_id\` is not null
    )
    and not exists (select 1 from \`entry_heads\` h where h.\`entry_id\` = \`entries\`.\`id\`)
    and not exists (select 1 from \`content_revisions\` r where r.\`entry_id\` = \`entries\`.\`id\`)
  `.execute(db);
  const revoked =
    await sql`delete from \`admin_role_permissions\` where \`action\` = ${EXPORT_ACTION}`.execute(db);
  if (Number(revoked.numAffectedRows ?? 0) > 0) {
    await sql`update \`system_versions\` set \`permissions_version\` = \`permissions_version\` + 1,
      \`updated_at\` = current_timestamp(6)`.execute(db);
  }
  await sql`
    update \`webhooks\` set \`events\` = (
      select coalesce(json_arrayagg(j.e), json_array())
      from json_table(\`webhooks\`.\`events\`, '$[*]' columns (e varchar(255) path '$')) as j
      where j.e <> ${PULLED_EVENT}
    )
    where json_contains(\`events\`, json_quote(${PULLED_EVENT}))
  `.execute(db);
  await sql`alter table \`change_set_items\` drop column \`promotion\``.execute(db);
  await sql`drop index \`change_sets_promotion_key_uq\` on \`change_sets\``.execute(db);
  await sql`alter table \`change_sets\` drop column \`promotion_key\`, drop column \`promoted_from\``.execute(
    db,
  );
  await sql`drop table \`promotions\``.execute(db);
  await sql`drop table \`environments\``.execute(db);
};
