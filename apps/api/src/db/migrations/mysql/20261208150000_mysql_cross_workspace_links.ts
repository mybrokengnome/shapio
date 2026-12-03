import { sql, type Kysely } from 'kysely';
import { executeIdempotentDdl } from '../../ddl.js';
import type { DB } from '../../types.js';

/**
 * MySQL twin of `../20261208150000_mysql_cross_workspace_links.ts`: drops the foreign key from relation edges
 * to the entries they link (and the index MySQL created for it, if `relation_edges_target_idx` did not replace
 * it), so linking an entry never locks its row. `down` removes edges whose entry is gone, then restores the key.
 */
const ddlDb = (db: Kysely<unknown>) => db as unknown as Kysely<DB>;

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await executeIdempotentDdl(
    ddlDb(db),
    sql`alter table \`relation_edges\` drop foreign key \`relation_edges_target_entry_id_fkey\``,
  );
  await executeIdempotentDdl(
    ddlDb(db),
    sql`alter table \`relation_edges\` drop index \`relation_edges_target_entry_id_fkey\``,
  );
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`
    delete edge from \`relation_edges\` edge
    left join \`entries\` entry on entry.id = edge.target_entry_id
    where entry.id is null
  `.execute(db);
  await executeIdempotentDdl(
    ddlDb(db),
    sql`alter table \`relation_edges\` add constraint \`relation_edges_target_entry_id_fkey\` foreign key (\`target_entry_id\`) references \`entries\` (\`id\`)`,
  );
};
