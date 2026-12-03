import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { mysqlPoolOptions } from '../src/db/mysql/driver.js';
import { testDialect } from './helpers/dialect.js';
import { startInstances, type TestInstance, type TestInstances } from './helpers/instances.js';
import { waitFor } from './helpers/waitFor.js';

type Listed = { items: Array<{ definition: { apiKey: string } }> };
type Delivery = { id: string; lastResponseStatus: number | null; lastError: string | null };

/**
 * The test databases (SQLite: files) this process created that still exist, asked of the database server
 * (or the directory), not of the helper. Names follow testDatabase.ts: `shapio_t_<pid>_<random>`.
 */
const testDatabasesOfThisProcess = async (): Promise<string[]> => {
  const prefix = `shapio_t_${process.pid}_`;
  const dialect = testDialect();
  if (dialect === 'sqlite') {
    return readdirSync(inject('testSqliteDirectory'))
      .filter((file) => file.startsWith(prefix) && file.endsWith('.db'))
      .map((file) => file.slice(0, -'.db'.length))
      .sort();
  }
  if (dialect === 'mysql') {
    const connection = await mysql.createConnection(mysqlPoolOptions(inject('testDatabaseAdminUrl'), 1));
    try {
      const [rows] = await connection.query<mysql.RowDataPacket[]>(
        'select schema_name as name from information_schema.schemata where schema_name like ?',
        [`${prefix}%`],
      );
      return rows.map((row) => String(row.name)).sort();
    } finally {
      await connection.end();
    }
  }
  const client = new pg.Client({ connectionString: inject('testDatabaseAdminUrl') });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string }>(
      'select datname as name from pg_database where datname like $1',
      [`${prefix}%`],
    );
    return rows.map((row) => row.name).sort();
  } finally {
    await client.end();
  }
};

/** PIDs of this test process's child processes (the spawned servers). */
const childPids = (): string[] => {
  try {
    return execFileSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' })
      .split('\n')
      .filter((pid) => pid !== '')
      .sort();
  } catch (error) {
    // pgrep exits 1 when nothing matches.
    if ((error as { status?: number }).status === 1) {
      return [];
    }
    throw error;
  }
};

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** helpers/instances.ts: several servers, each on its own database (plan promotion §10–11). */
describe('test instances with their own databases', { timeout: 120_000 }, () => {
  let instances: TestInstances;

  beforeAll(async () => {
    instances = await startInstances([{ name: 'dev' }, { name: 'staging' }, { name: 'production' }], {
      env: { OUTBOUND_PRIVATE_NETWORK_ALLOWLIST: '127.0.0.1/32' },
    });
  }, 120_000);
  afterAll(async () => {
    await instances?.teardown();
  }, 120_000);

  it('starts three instances on three databases', async () => {
    const [dev, staging, production] = instances.all as [TestInstance, TestInstance, TestInstance];
    expect(new Set(instances.all.map((instance) => instance.database.name)).size).toBe(3);
    expect(new Set(instances.all.map((instance) => instance.url)).size).toBe(3);
    // Cloned from one template, yet each has its own item ID key and schema ID, like separate servers.
    const identities = await Promise.all(
      instances.all.map((instance) =>
        instance.database.db
          .selectFrom('system_versions')
          .select(['item_id_key', 'schema_id'])
          .executeTakeFirstOrThrow(),
      ),
    );
    const keys = identities.map((identity) => identity.item_id_key);
    expect(keys.every((key) => /^[0-9a-f]{64}$/.test(key ?? ''))).toBe(true);
    expect(new Set(keys).size).toBe(3);
    expect(new Set(identities.map((identity) => identity.schema_id)).size).toBe(3);

    const created = await dev.client.post('/api/admin/models', {
      definition: {
        kind: 'collection',
        apiKey: 'probe',
        label: 'Probe',
        fields: [{ apiKey: 'title', label: 'Title', type: 'string' }],
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const apiKeysOn = async (instance: TestInstance) => {
      const listed = await instance.client.get<Listed>('/api/admin/models');
      expect(listed.status).toBe(200);
      return listed.body.items.map((item) => item.definition.apiKey);
    };
    expect(await apiKeysOn(dev)).toContain('probe');
    expect(await apiKeysOn(staging)).not.toContain('probe');
    expect(await apiKeysOn(production)).not.toContain('probe');
  });

  it('creates a second workspace on one instance', async () => {
    const staging = instances.get('staging');
    expect(staging.workspaceKey).toMatch(/^[a-z]/);
    const second = await staging.createWorkspace('second');
    expect(second).toMatchObject({ key: 'second', isPrimary: false });
    const models = await staging.clientFor('second').get<Listed>('/api/admin/models');
    expect(models.status).toBe(200);
  });

  it('each instance reaches the next one over HTTP', async () => {
    const ring = instances.all.map((from, index) => ({
      from,
      to: instances.all[(index + 1) % instances.all.length] as TestInstance,
      path: `/api/instances-probe/${randomUUID()}`,
    }));
    await Promise.all(
      ring.map(async ({ from, to, path }) => {
        // A webhook test delivery: the sending server makes the request (through the outbound allowlist).
        const webhook = await from.client.post<{ webhook: { id: string } }>('/api/admin/webhooks', {
          name: `to ${to.name}`,
          url: `${to.url}${path}`,
          events: ['entry.*'],
          allowPrivateNetwork: true,
          maxAttempts: 1,
        });
        expect(webhook.status, JSON.stringify(webhook.body)).toBe(201);
        const id = webhook.body.webhook.id;
        expect((await from.client.post(`/api/admin/webhooks/${id}/test`, {})).status).toBe(202);
        const delivery = await waitFor(
          async () => {
            const page = await from.client.get<{ items: Delivery[] }>(`/api/admin/webhooks/${id}/deliveries`);
            const [latest] = page.body.items;
            return latest && (latest.lastResponseStatus !== null || latest.lastError !== null) && latest;
          },
          { description: `${from.name}'s test delivery to ${to.name} to get an answer` },
        );
        // The receiver has no such route: its 404 is the proof the request arrived.
        expect(delivery.lastResponseStatus, delivery.lastError ?? '').toBe(404);
        await to.server.waitForLog((line) => line.msg === 'request' && line.path === path, {
          description: `${to.name}'s request line for ${path}`,
        });
      }),
    );
  });

  it('a start that fails halfway removes everything it created', async () => {
    const before = { databases: await testDatabasesOfThisProcess(), children: childPids() };
    await expect(
      startInstances([
        { name: 'fine' },
        { name: 'broken', env: { OUTBOUND_PRIVATE_NETWORK_ALLOWLIST: 'not-a-network' } },
      ]),
    ).rejects.toThrow(/broken|exited/);
    expect(await testDatabasesOfThisProcess()).toEqual(before.databases);
    expect(childPids()).toEqual(before.children);
  });

  it('teardown stops every server and removes every database', async () => {
    const names = instances.all.map((instance) => instance.database.name);
    expect(await testDatabasesOfThisProcess()).toEqual(expect.arrayContaining(names));
    for (const instance of instances.all) {
      expect(isRunning(instance.server.pid)).toBe(true);
    }
    await instances.teardown();
    const left = await testDatabasesOfThisProcess();
    expect(names.filter((name) => left.includes(name))).toEqual([]);
    expect(childPids()).toEqual([]);
    for (const instance of instances.all) {
      expect(isRunning(instance.server.pid), `${instance.name} pid ${instance.server.pid}`).toBe(false);
      expect(
        (await fetch(`${instance.url}/api/health`).catch(() => undefined))?.status,
        `${instance.name} still answers`,
      ).toBeUndefined();
    }
  });
});
