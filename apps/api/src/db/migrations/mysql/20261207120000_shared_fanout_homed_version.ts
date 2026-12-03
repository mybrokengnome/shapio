import { sql, type Kysely } from 'kysely';
import { executeIdempotentDdl } from '../../ddl.js';
import type { DB } from '../../types.js';

/**
 * MySQL twin of `../20261207120000_shared_fanout_homed_version.ts`. The column is added idempotently, so
 * running `up` again finishes the work.
 */
const ddlDb = (db: Kysely<unknown>) => db as unknown as Kysely<DB>;

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await executeIdempotentDdl(
    ddlDb(db),
    sql`alter table \`shared_fanout_state\` add column \`homed_version\` int`,
  );
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`alter table \`shared_fanout_state\` drop column \`homed_version\``.execute(db);
};
