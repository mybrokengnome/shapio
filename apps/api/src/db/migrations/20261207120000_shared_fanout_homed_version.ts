import { sql, type Kysely } from 'kysely';

/**
 * Shared entries (plan shared-content, D3): `shared_fanout_state.homed_version` is the schema version of the
 * activation that last made the workspace a type's home. A reading workspace whose latest link to it was taken
 * at an older schema version links it again with its next number, so a pin taken after a type is homed again
 * never maps to the home's state from an earlier homed period, however far the fan-out job is behind. Null
 * (state written before this column) judges no link stale. SQLite and MySQL have their own twins.
 */
export const up = async (db: Kysely<unknown>): Promise<void> => {
  await sql`alter table shared_fanout_state add column homed_version integer`.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`alter table shared_fanout_state drop column homed_version`.execute(db);
};
