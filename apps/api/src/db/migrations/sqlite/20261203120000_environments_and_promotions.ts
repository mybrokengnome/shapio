import { sql, type Kysely } from 'kysely';
import {
  EXPORT_ACTION,
  PROMOTION_STATUSES,
  PULL_JOB_TYPE,
  PULLED_EVENT,
  UNSHIPPED_STATUSES,
} from '../20261203120000_environments_and_promotions.js';

/**
 * SQLite twin of `../20261203120000_environments_and_promotions.ts`. SQLite adds and drops one column per
 * statement and cannot drop a column an index uses, so the unique index goes first. Webhook events are a JSON
 * array.
 */
const statusList = () => sql.join(PROMOTION_STATUSES.map((status) => sql.lit(status)));
const unshipped = () => sql.join(UNSHIPPED_STATUSES.map((status) => sql.lit(status)));

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`create table "environments" (
    "id" text_uuid not null default (gen_random_uuid()),
    "site_id" text_uuid not null,
    "name" text not null,
    "position" integer not null default 0,
    "url" text not null,
    "upstream_site_key" text not null,
    "secrets_encrypted" text not null,
    "secret_env_refs" text_jsonb not null default ('{}'),
    "allow_private_network" integer_boolean not null default 0,
    "enabled" integer_boolean not null default 1,
    "created_by" text_uuid,
    "created_at" text_timestamptz not null default (shapio_now()),
    "updated_at" text_timestamptz not null default (shapio_now()),
    "version" integer not null default 1,
    constraint "environments_name_check" CHECK (((length(name) >= 1) AND (length(name) <= 100))),
    constraint "environments_url_check" CHECK (((length(url) >= 1) AND (length(url) <= 2048))),
    constraint "environments_upstream_site_key_check" CHECK (
      ((length(upstream_site_key) >= 1) AND (length(upstream_site_key) <= 64))
    ),
    constraint "environments_site_id_fkey" foreign key (site_id) references sites (id) on delete cascade,
    constraint "environments_pkey" primary key (id)
  )`.execute(db);
  await sql`create unique index "environments_site_name_uq" on "environments" (site_id, lower(name))`.execute(
    db,
  );
  await sql`create table "promotions" (
    "id" text_uuid not null default (gen_random_uuid()),
    "site_id" text_uuid not null,
    "environment_id" text_uuid,
    "environment_name" text not null,
    "upstream_change_set_id" text_uuid not null,
    "upstream_title" text not null,
    "status" text not null default ('queued'),
    "overwrite" text_jsonb not null default ('[]'),
    "plan" text_jsonb,
    "error" text_jsonb,
    "change_set_id" text_uuid,
    "media_written" text_jsonb not null default ('[]'),
    "requested_by" text_uuid,
    "requested_by_token" text_uuid,
    "job_id" text_uuid,
    "created_at" text_timestamptz not null default (shapio_now()),
    "updated_at" text_timestamptz not null default (shapio_now()),
    "finished_at" text_timestamptz,
    constraint "promotions_status_check" CHECK ((status IN (${statusList()}))),
    constraint "promotions_site_id_fkey" foreign key (site_id) references sites (id) on delete cascade,
    constraint "promotions_environment_id_fkey" foreign key (environment_id)
      references environments (id) on delete set null,
    constraint "promotions_change_set_id_fkey" foreign key (change_set_id)
      references change_sets (id) on delete set null,
    constraint "promotions_pkey" primary key (id)
  )`.execute(db);
  await sql`create index "promotions_site_created_idx" on "promotions" (site_id, created_at)`.execute(db);
  await sql`create index "promotions_environment_created_idx" on "promotions" (environment_id, created_at)`.execute(
    db,
  );
  await sql`alter table "change_sets" add column "promoted_from" text_jsonb`.execute(db);
  await sql`alter table "change_sets" add column "promotion_key" text`.execute(db);
  await sql`create unique index "change_sets_promotion_key_uq" on "change_sets" (site_id, promotion_key)`.execute(
    db,
  );
  await sql`alter table "change_set_items" add column "promotion" text_jsonb`.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`delete from "jobs" where type = ${PULL_JOB_TYPE}`.execute(db);
  await sql`
    delete from "schema_drafts" where change_set_id in (
      select id from "change_sets" where promoted_from is not null and status in (${unshipped()})
    )
  `.execute(db);
  await sql`
    update "change_sets" set status = 'discarded', schedule_job_id = null, scheduled_for = null
    where promoted_from is not null and status in (${unshipped()})
  `.execute(db);
  await sql`
    delete from "entries"
    where id in (
      select i.entry_id from "change_set_items" i join "change_sets" s on s.id = i.change_set_id
      where s.promoted_from is not null and s.status = 'discarded' and i.entry_id is not null
    )
    and not exists (select 1 from "entry_heads" h where h.entry_id = "entries".id)
    and not exists (select 1 from "content_revisions" r where r.entry_id = "entries".id)
  `.execute(db);
  const revoked = await sql`delete from "admin_role_permissions" where action = ${EXPORT_ACTION}`.execute(db);
  if (Number(revoked.numAffectedRows ?? 0) > 0) {
    await sql`update "system_versions" set permissions_version = permissions_version + 1, updated_at = shapio_now()`.execute(
      db,
    );
  }
  await sql`
    update "webhooks" set events = (
      select json_group_array(value) from json_each("webhooks".events) where value <> ${PULLED_EVENT}
    )
    where exists (select 1 from json_each("webhooks".events) where value = ${PULLED_EVENT})
  `.execute(db);
  await sql`alter table "change_set_items" drop column "promotion"`.execute(db);
  await sql`drop index "change_sets_promotion_key_uq"`.execute(db);
  await sql`alter table "change_sets" drop column "promotion_key"`.execute(db);
  await sql`alter table "change_sets" drop column "promoted_from"`.execute(db);
  await sql`drop table "promotions"`.execute(db);
  await sql`drop table "environments"`.execute(db);
};
