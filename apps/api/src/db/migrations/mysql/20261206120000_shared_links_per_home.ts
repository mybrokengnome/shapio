import { sql, type Kysely } from 'kysely';
import { executeIdempotentDdl } from '../../ddl.js';
import type { DB } from '../../types.js';

/**
 * MySQL twin of `../20261206120000_shared_links_per_home.ts`. The snapshot foreign key (site_id, seq) needs an
 * index, so the plain one is added before the unique one is dropped. MySQL commits each DDL statement on its
 * own, so each is guarded (`executeIdempotentDdl`) and running it again finishes the work.
 */
const ddlDb = (db: Kysely<unknown>) => db as unknown as Kysely<DB>;

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await executeIdempotentDdl(
    ddlDb(db),
    sql`alter table \`shared_content_links\` add index \`shared_content_links_snapshot_idx\` (\`site_id\`, \`seq\`)`,
  );
  await executeIdempotentDdl(
    ddlDb(db),
    sql`alter table \`shared_content_links\` drop index \`shared_content_links_snapshot_uq\``,
  );
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`
    delete link from \`shared_content_links\` link
    join \`shared_content_links\` kept
      on kept.site_id = link.site_id and kept.seq = link.seq and kept.home_site_id < link.home_site_id
  `.execute(db);
  await executeIdempotentDdl(
    ddlDb(db),
    sql`alter table \`shared_content_links\` add unique index \`shared_content_links_snapshot_uq\` (\`site_id\`, \`seq\`)`,
  );
  await executeIdempotentDdl(
    ddlDb(db),
    sql`alter table \`shared_content_links\` drop index \`shared_content_links_snapshot_idx\``,
  );
};
