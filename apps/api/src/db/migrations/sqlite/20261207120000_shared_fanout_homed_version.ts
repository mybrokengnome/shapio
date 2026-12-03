import { sql, type Kysely } from 'kysely';

/** SQLite twin of `../20261207120000_shared_fanout_homed_version.ts`: the same column, added and dropped. */
export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`alter table "shared_fanout_state" add column "homed_version" integer`.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`alter table "shared_fanout_state" drop column "homed_version"`.execute(db);
};
