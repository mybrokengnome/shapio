import { sql, type Kysely } from 'kysely';

/** SQLite twin of `../20261206120000_shared_links_per_home.ts`: the same statements, its `delete` spelling. */
export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`create index "shared_content_links_snapshot_idx" on "shared_content_links" (site_id, seq)`.execute(
    db,
  );
  await sql`drop index "shared_content_links_snapshot_uq"`.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`
    delete from shared_content_links
    where exists (
      select 1 from shared_content_links kept
      where kept.site_id = shared_content_links.site_id and kept.seq = shared_content_links.seq
        and kept.home_site_id < shared_content_links.home_site_id
    )
  `.execute(db);
  await sql`create unique index "shared_content_links_snapshot_uq" on "shared_content_links" (site_id, seq)`.execute(
    db,
  );
  await sql`drop index "shared_content_links_snapshot_idx"`.execute(db);
};
