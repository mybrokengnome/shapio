import { sql, type Kysely } from 'kysely';
import { CHANGED_EVENT, FAN_OUT_JOB_TYPE } from '../20261204120000_shared_entries.js';
import { rebuildWithCheck } from './rebuildWithCheck.js';

/**
 * SQLite twin of `../20261204120000_shared_entries.ts`. SQLite adds a column with a foreign key in place (its
 * default is null), but cannot drop one, so `down` rebuilds `models` without it (after dropping its index).
 * Webhook events are a JSON array.
 */
const HOME_COLUMN =
  /,\s*"home_site_id" text_uuid constraint "models_home_site_id_fkey" references sites \(id\)/;

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`
    alter table "models"
      add column "home_site_id" text_uuid constraint "models_home_site_id_fkey" references sites (id)
  `.execute(db);
  await sql`create index "models_home_site_idx" on "models" (home_site_id)`.execute(db);
  await sql`alter table "schema_activations" add column "home_site_id" text_uuid`.execute(db);
  await sql`create table "shared_content_links" (
    "site_id" text_uuid not null,
    "seq" bigint not null,
    "home_site_id" text_uuid not null,
    "home_seq" bigint not null,
    "created_at" text_timestamptz not null default (shapio_now()),
    constraint "shared_content_links_site_id_fkey" foreign key (site_id) references sites (id) on delete cascade,
    constraint "shared_content_links_snapshot_fkey" foreign key (site_id, seq)
      references publication_snapshots (site_id, seq) on delete cascade,
    constraint "shared_content_links_pkey" primary key (site_id, home_site_id, seq)
  )`.execute(db);
  await sql`create unique index "shared_content_links_snapshot_uq" on "shared_content_links" (site_id, seq)`.execute(
    db,
  );
  await sql`create table "shared_fanout_state" (
    "home_site_id" text_uuid not null,
    "requested_seq" bigint not null default 0,
    "linked_seq" bigint not null default 0,
    "force" integer_boolean not null default 0,
    "updated_at" text_timestamptz not null default (shapio_now()),
    constraint "shared_fanout_state_home_site_id_fkey" foreign key (home_site_id)
      references sites (id) on delete cascade,
    constraint "shared_fanout_state_pkey" primary key (home_site_id)
  )`.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`delete from "jobs" where type = ${FAN_OUT_JOB_TYPE}`.execute(db);
  await sql`
    update "webhooks" set events = (
      select json_group_array(value) from json_each("webhooks".events) where value <> ${CHANGED_EVENT}
    )
    where exists (select 1 from json_each("webhooks".events) where value = ${CHANGED_EVENT})
  `.execute(db);
  await sql`drop table "shared_fanout_state"`.execute(db);
  await sql`drop table "shared_content_links"`.execute(db);
  await sql`alter table "schema_activations" drop column "home_site_id"`.execute(db);
  await sql`drop index "models_home_site_idx"`.execute(db);
  await rebuildWithCheck(db, {
    table: 'models',
    step: 'shared_entries',
    rewrite: (definition) => {
      if (!/^create table "models"/i.test(definition) || !HOME_COLUMN.test(definition)) {
        throw new Error(`models: unexpected definition ${definition}`);
      }
      return definition.replace(HOME_COLUMN, '');
    },
  });
};
