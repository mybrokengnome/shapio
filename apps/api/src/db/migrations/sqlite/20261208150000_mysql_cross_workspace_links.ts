import type { Kysely } from 'kysely';

/**
 * SQLite twin of `../20261208150000_mysql_cross_workspace_links.ts`: nothing to change. SQLite runs one write
 * at a time, so its foreign key from relation edges to entries never holds back another write.
 */
export const up = async (_db: Kysely<unknown>): Promise<void> => {};

export const down = async (_db: Kysely<unknown>): Promise<void> => {};
