import type { Kysely } from 'kysely';

/**
 * MySQL only (plan shared-content, D8): its twin drops the foreign key from `relation_edges.target_entry_id` to
 * `entries`. On MySQL that key's check holds a shared lock on the linked entry's row until the linking
 * transaction commits, so a long change set ship or import in a workspace that links a shared entry would hold
 * back every edit of that entry in its home. PostgreSQL checks the key with a lock that never conflicts with an
 * edit (KEY SHARE against NO KEY UPDATE) and keeps it; SQLite runs one write at a time and keeps it too.
 *
 * What the key guarded is covered without it: every relation value is checked against live entries before its
 * edges are written (`content/write/references.ts`); a publish holds a shared entry against its delete
 * (`lockSharedEntryLinks`); and an entry row is only ever removed by a workspace purge, which removes the edges
 * that point at it first (`repositories/contentPurge.ts`). An edge left pointing at a purged entry mirrors the
 * stored relation value, which reads as missing everywhere.
 */
export const up = async (_db: Kysely<unknown>): Promise<void> => {};

export const down = async (_db: Kysely<unknown>): Promise<void> => {};
