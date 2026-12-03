import { sql, type Kysely } from 'kysely';

/**
 * Shared entries (plan shared-content, D3): a reading workspace's snapshot number may link several homes. The
 * first number a workspace takes after homes appeared (its creation, or its own publish before the fan-out
 * reached it) links every home it had no link to yet, so a pinned read at any of its numbers finds every home's
 * entries. `shared_content_links` keeps its primary key (one link per home and number); the unique index on
 * (site_id, seq) becomes a plain one, still the key the ledger and the snapshot foreign key use. The new index
 * is built before the unique one goes, so the foreign key always has one. `down` keeps one link per number (the
 * lowest home ID) before restoring the unique index. SQLite and MySQL have their own twins.
 */
export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`create index shared_content_links_snapshot_idx on shared_content_links (site_id, seq)`.execute(
    db,
  );
  await sql`drop index shared_content_links_snapshot_uq`.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`
    delete from shared_content_links link
    using shared_content_links kept
    where kept.site_id = link.site_id and kept.seq = link.seq and kept.home_site_id < link.home_site_id
  `.execute(db);
  await sql`create unique index shared_content_links_snapshot_uq on shared_content_links (site_id, seq)`.execute(
    db,
  );
  await sql`drop index shared_content_links_snapshot_idx`.execute(db);
};
