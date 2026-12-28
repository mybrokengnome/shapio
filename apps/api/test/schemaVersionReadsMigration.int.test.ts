import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { PRIMARY_SITE_ID } from '../src/constants/sites.js';
import * as postgresMigration from '../src/db/migrations/20261223120000_schema_version_reads.js';
import * as mysqlMigration from '../src/db/migrations/mysql/20261223120000_schema_version_reads.js';
import * as sqliteMigration from '../src/db/migrations/sqlite/20261223120000_schema_version_reads.js';
import * as usageRepository from '../src/repositories/usage.js';
import { testDialect } from './helpers/dialect.js';
import { useTestDatabase } from './helpers/testDatabase.js';

const MIGRATIONS = { postgres: postgresMigration, mysql: mysqlMigration, sqlite: sqliteMigration } as const;

/**
 * The per-version reads migration on every dialect: each `token_reads` day that recorded a schema version
 * becomes one request at that version (the true count was never kept), days without one add nothing, and
 * `down` drops the table.
 */
describe('migration: schema version reads', () => {
  const database = useTestDatabase();
  const { up, down } = MIGRATIONS[testDialect()];

  it('backfills one request per day that recorded a version, and rolls back', async () => {
    const { db } = database.current;
    const at = (day: string) => new Date(`${day}T12:00:00.000Z`);
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await usageRepository.upsertTokenReads(
      [
        { day: yesterday, principalKey: 'token:a', lastSchemaVersion: 3 },
        { day: today, principalKey: 'token:a', lastSchemaVersion: 5 },
        { day: today, principalKey: 'token:b', lastSchemaVersion: null },
      ].map((row) => ({
        ...row,
        siteId: PRIMARY_SITE_ID,
        requests: 7,
        lastSnapshot: null,
        lastReadAt: at(row.day),
      })),
      db,
    );
    const migrationDb = db as unknown as Kysely<unknown>;
    await down(migrationDb);
    await up(migrationDb);

    const rows = await usageRepository.schemaVersionReadsSince(PRIMARY_SITE_ID, '2000-01-01', db);
    expect(rows.sort((a, b) => a.schemaVersion - b.schemaVersion)).toEqual([
      { schemaVersion: 3, principalKey: 'token:a', tokenName: null, reads: 1, lastReadAt: at(yesterday) },
      { schemaVersion: 5, principalKey: 'token:a', tokenName: null, reads: 1, lastReadAt: at(today) },
    ]);

    await down(migrationDb);
    await expect(
      usageRepository.schemaVersionReadsSince(PRIMARY_SITE_ID, '2000-01-01', db),
    ).rejects.toThrow();
    await up(migrationDb);
  });
});
