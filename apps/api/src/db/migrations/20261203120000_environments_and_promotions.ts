import { sql, type Kysely } from 'kysely';

/**
 * Pulling a change set from another instance (plan promotion):
 * - `environments`: the upstreams a workspace can pull from (URL, upstream workspace key, a read token stored as
 *   deployment connection secrets are), deleted with their workspace.
 * - `promotions`: one pull each, the `changeSet.pull` job's checkpoint (status, dry-run plan, error, the arrived
 *   set, media files written so far for cleanup).
 * - `change_sets.promoted_from` (provenance: origin and every hop) and `change_sets.promotion_key` (one local
 *   set per upstream set, unique per workspace; a null key never conflicts).
 * - `change_set_items.promotion`: what a pulled entry item publishes and the state it expects on this
 *   instance; null for every other item.
 * Columns are only added (no table rebuild on any dialect); no index on `entry_heads`. The `changes.export`
 * action needs no grant here: Owner and Admin get every action at startup (`ensureSystemRoles`), no other role
 * gets it by default. `down` discards arrived sets that have not shipped (their items would otherwise ship
 * without the guard), deletes their bare entries, the pull jobs, the `changes.export` grants and the
 * `change_set.pulled` event from webhook subscriptions. SQLite and MySQL have their own twins.
 */
export const PROMOTION_STATUSES = [
  'queued',
  'fetching',
  'planning',
  'transferring',
  'creating',
  'done',
  'refused',
  'failed',
  'canceled',
] as const;
/** The job this feature adds (removed by `down`); `PUBLISHING_JOBS.changeSetPull`. */
export const PULL_JOB_TYPE = 'changeSet.pull';
/** The webhook event this feature adds (removed from subscriptions by `down`); `CHANGE_SET_EVENTS.pulled`. */
export const PULLED_EVENT = 'change_set.pulled';
/** The permission this feature adds (its grants are removed by `down`). */
export const EXPORT_ACTION = 'changes.export';
/** Arrived sets `down` discards: not shipped, not shipping, not already discarded. */
export const UNSHIPPED_STATUSES = ['open', 'scheduled', 'failed'] as const;

const statusList = () => sql.join(PROMOTION_STATUSES.map((status) => sql.lit(status)));
const unshipped = () => sql.join(UNSHIPPED_STATUSES.map((status) => sql.lit(status)));

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`
    create table environments (
      id uuid not null default gen_random_uuid(),
      site_id uuid not null,
      name text not null,
      position integer not null default 0,
      url text not null,
      upstream_site_key text not null,
      secrets_encrypted text not null,
      secret_env_refs jsonb not null default '{}'::jsonb,
      allow_private_network boolean not null default false,
      enabled boolean not null default true,
      created_by uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      version integer not null default 1,
      constraint environments_pkey primary key (id),
      constraint environments_site_id_fkey foreign key (site_id) references sites (id) on delete cascade,
      constraint environments_name_check check (length(name) >= 1 and length(name) <= 100),
      constraint environments_url_check check (length(url) >= 1 and length(url) <= 2048),
      constraint environments_upstream_site_key_check
        check (length(upstream_site_key) >= 1 and length(upstream_site_key) <= 64)
    )
  `.execute(db);
  // Names are unique per workspace, case-insensitively (the media_folders_sibling_name_uq pattern).
  await sql`create unique index environments_site_name_uq on environments (site_id, lower(name))`.execute(db);
  await sql`
    create table promotions (
      id uuid not null default gen_random_uuid(),
      site_id uuid not null,
      environment_id uuid,
      environment_name text not null,
      upstream_change_set_id uuid not null,
      upstream_title text not null,
      status text not null default 'queued',
      overwrite jsonb not null default '[]'::jsonb,
      plan jsonb,
      error jsonb,
      change_set_id uuid,
      media_written jsonb not null default '[]'::jsonb,
      requested_by uuid,
      requested_by_token uuid,
      job_id uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      finished_at timestamptz,
      constraint promotions_pkey primary key (id),
      constraint promotions_site_id_fkey foreign key (site_id) references sites (id) on delete cascade,
      constraint promotions_environment_id_fkey foreign key (environment_id)
        references environments (id) on delete set null,
      constraint promotions_change_set_id_fkey foreign key (change_set_id)
        references change_sets (id) on delete set null,
      constraint promotions_status_check check (status in (${statusList()}))
    )
  `.execute(db);
  await sql`create index promotions_site_created_idx on promotions (site_id, created_at)`.execute(db);
  await sql`create index promotions_environment_created_idx on promotions (environment_id, created_at)`.execute(
    db,
  );
  await sql`
    alter table change_sets
      add column promoted_from jsonb,
      add column promotion_key text
  `.execute(db);
  await sql`
    create unique index change_sets_promotion_key_uq on change_sets (site_id, promotion_key)
  `.execute(db);
  await sql`alter table change_set_items add column promotion jsonb`.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`delete from jobs where type = ${PULL_JOB_TYPE}`.execute(db);
  // Arrived sets that have not shipped go: their items publish only with the guard this migration's column holds.
  await sql`
    delete from schema_drafts where change_set_id in (
      select id from change_sets where promoted_from is not null and status in (${unshipped()})
    )
  `.execute(db);
  await sql`
    update change_sets set status = 'discarded', schedule_job_id = null, scheduled_for = null
    where promoted_from is not null and status in (${unshipped()})
  `.execute(db);
  // Bare entries a pull created for a set that never shipped (no heads, no revisions); their items go with them.
  await sql`
    delete from entries e
    where e.id in (
      select i.entry_id from change_set_items i join change_sets s on s.id = i.change_set_id
      where s.promoted_from is not null and s.status = 'discarded' and i.entry_id is not null
    )
    and not exists (select 1 from entry_heads h where h.entry_id = e.id)
    and not exists (select 1 from content_revisions r where r.entry_id = e.id)
  `.execute(db);
  await sql`
    with revoked as (
      delete from admin_role_permissions where action = ${EXPORT_ACTION} returning 1
    )
    update system_versions set permissions_version = permissions_version + 1, updated_at = now()
    where exists (select 1 from revoked)
  `.execute(db);
  await sql`
    update webhooks set events = array(select e from unnest(events) as e where e <> ${PULLED_EVENT})
    where ${PULLED_EVENT} = any(events)
  `.execute(db);
  await sql`alter table change_set_items drop column promotion`.execute(db);
  await sql`drop index change_sets_promotion_key_uq`.execute(db);
  await sql`alter table change_sets drop column promotion_key, drop column promoted_from`.execute(db);
  await sql`drop table promotions`.execute(db);
  await sql`drop table environments`.execute(db);
};
