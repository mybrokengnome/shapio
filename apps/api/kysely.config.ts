import { resolve } from 'node:path';
import { defineConfig } from 'kysely-ctl';
import { loadConfig, loadEnvFileIfPresent } from './src/config/index.js';
import { createDb } from './src/db/index.js';
import { createMigrator } from './src/db/migrator.js';

// Development tooling only (pnpm db:*). The server and `shapio migrate` use src/db/migrator.ts directly.
loadEnvFileIfPresent(resolve(import.meta.dirname, '../../.env'));
const config = loadConfig();

const db = createDb({
  connectionString: config.database.url,
  poolMax: 2,
  applicationName: 'shapio-kysely-ctl',
});

export default defineConfig({
  kysely: db,
  migrations: {
    // The server's own migrator: the same static list per dialect, out-of-order migrations rejected, and on
    // SQLite foreign keys off while a step runs, so a rebuilt table leaves no stale reference behind.
    migrator: () => createMigrator(db),
  },
});
