import { sql, type Kysely } from 'kysely';

/**
 * Shared entries (plan shared-content, ADR 0017): a shared content type can have a home workspace whose
 * entries every workspace reads and links to.
 * - `models.home_site_id`: the home, on the family root only (null: entries per workspace, as before). No
 *   cascade: a workspace cannot be deleted while it is a home.
 * - `schema_activations.home_site_id`: the home a definition had at each schema version, so a pinned snapshot
 *   reads from where the entries were then. No foreign key, like `site_id` (history outlives a workspace).
 * - `shared_content_links`: a reading workspace's snapshot number and the home's number it maps to (at most one
 *   home per number). `home_site_id` has no foreign key: a reader's history outlives a deleted former home.
 * - `shared_fanout_state`: one row per workspace that is a home, the fan-out job's progress.
 * Columns are only added (no table rebuild on PostgreSQL); no index on `entry_heads`. `down` drops it all and
 * removes the fan-out jobs and the `shared_entries.changed` event from webhook subscriptions; entries stay in
 * their home. SQLite and MySQL have their own twins.
 */
/** The job this feature adds (removed by `down`); `SHARED_ENTRIES_FAN_OUT_JOB`. */
export const FAN_OUT_JOB_TYPE = 'sharedEntries.fanOut';
/** The webhook event this feature adds (removed from subscriptions by `down`); `SHARED_ENTRIES_CHANGED_EVENT`. */
export const CHANGED_EVENT = 'shared_entries.changed';

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`
    alter table models
      add column home_site_id uuid constraint models_home_site_id_fkey references sites (id)
  `.execute(db);
  await sql`create index models_home_site_idx on models (home_site_id)`.execute(db);
  await sql`alter table schema_activations add column home_site_id uuid`.execute(db);
  await sql`
    create table shared_content_links (
      site_id uuid not null,
      seq bigint not null,
      home_site_id uuid not null,
      home_seq bigint not null,
      created_at timestamptz not null default now(),
      constraint shared_content_links_pkey primary key (site_id, home_site_id, seq),
      constraint shared_content_links_site_id_fkey foreign key (site_id) references sites (id) on delete cascade,
      constraint shared_content_links_snapshot_fkey foreign key (site_id, seq)
        references publication_snapshots (site_id, seq) on delete cascade
    )
  `.execute(db);
  // One home per number; also the snapshot key the ledger joins on.
  await sql`create unique index shared_content_links_snapshot_uq on shared_content_links (site_id, seq)`.execute(
    db,
  );
  await sql`
    create table shared_fanout_state (
      home_site_id uuid not null,
      requested_seq bigint not null default 0,
      linked_seq bigint not null default 0,
      force boolean not null default false,
      updated_at timestamptz not null default now(),
      constraint shared_fanout_state_pkey primary key (home_site_id),
      constraint shared_fanout_state_home_site_id_fkey foreign key (home_site_id)
        references sites (id) on delete cascade
    )
  `.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`delete from jobs where type = ${FAN_OUT_JOB_TYPE}`.execute(db);
  await sql`
    update webhooks set events = array(select e from unnest(events) as e where e <> ${CHANGED_EVENT})
    where ${CHANGED_EVENT} = any(events)
  `.execute(db);
  await sql`drop table shared_fanout_state`.execute(db);
  await sql`drop table shared_content_links`.execute(db);
  await sql`alter table schema_activations drop column home_site_id`.execute(db);
  await sql`drop index models_home_site_idx`.execute(db);
  await sql`alter table models drop column home_site_id`.execute(db);
};
