import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import { WORKSPACE_HEADER } from '../../src/constants/sites.js';
import { ensureItemIdKey } from '../../src/content/itemIds.js';
import type { Database } from '../../src/db/index.js';
import { createAdmin, type TestAdmin } from './adminIdentity.js';
import { freePort } from './freePort.js';
import { createRoleToken } from './schemaAdmin.js';
import { spawnServer, type SpawnedServer } from './spawnServer.js';
import { createTestDatabase, type TestDatabase } from './testDatabase.js';
import { waitFor } from './waitFor.js';

/**
 * Several real Shapio servers, each a child process with its OWN database (a PostgreSQL or MySQL database
 * cloned from the run's migrated template, or a SQLite file copied from it), for tests where one instance
 * talks to another over HTTP (plan promotion §10–11: dev → staging → production). Contrast
 * twoInstances.int.test.ts, where two processes share one database.
 */

/** One instance to start: a name for messages and lookups, plus env vars for this instance only. */
export type InstanceSpec = { name: string; env?: Record<string, string> };

export type StartInstancesOptions = {
  /** Env vars every instance gets (an instance's own `env` wins). */
  env?: Record<string, string>;
};

export type InstanceAnswer<T = unknown> = { status: number; body: T };

/** `fetch` against one instance as its owner (bearer token), JSON in and out. */
export type InstanceClient = {
  request: <T = unknown>(path: string, init?: RequestInit) => Promise<InstanceAnswer<T>>;
  get: <T = unknown>(path: string) => Promise<InstanceAnswer<T>>;
  post: <T = unknown>(path: string, body?: unknown) => Promise<InstanceAnswer<T>>;
  put: <T = unknown>(path: string, body?: unknown) => Promise<InstanceAnswer<T>>;
  patch: <T = unknown>(path: string, body?: unknown) => Promise<InstanceAnswer<T>>;
  delete: <T = unknown>(path: string) => Promise<InstanceAnswer<T>>;
};

export type CreatedWorkspace = { id: string; key: string; name: string; isPrimary: boolean };

export type TestInstance = {
  name: string;
  /** e.g. http://127.0.0.1:54321 (also its PUBLIC_URL). */
  url: string;
  server: SpawnedServer;
  /** The instance's own database; `database.db` is a handle from the test process. */
  database: Pick<TestDatabase, 'name' | 'url' | 'db'>;
  /** An admin with the built-in owner role, created in the instance's database. */
  owner: TestAdmin;
  /** An API token bound to the owner role (network-wide). */
  token: string;
  /** The key of the instance's primary workspace (requests that name none go there). */
  workspaceKey: string;
  /** Requests as the owner token, on the primary workspace. */
  client: InstanceClient;
  /** Requests as the owner token on the named workspace (`shapio-workspace` header). */
  clientFor: (workspaceKey: string) => InstanceClient;
  /** Creates another workspace (POST /api/admin/workspaces) and returns it. */
  createWorkspace: (key: string, name?: string) => Promise<CreatedWorkspace>;
};

export type TestInstances = {
  all: TestInstance[];
  /** The instance started from the spec with this name (throws for an unknown name). */
  get: (name: string) => TestInstance;
  /** Stops every server and drops every database and media folder. Safe to call more than once. */
  teardown: () => Promise<void>;
};

/** Ports other local tools use (dev servers, docs, starters): never handed to a test instance. */
const RESERVED_PORTS = new Set([3000, 4300, 4321, 4330, 4331, 4421, 5173]);

const STARTUP_TIMEOUT_MS = 60_000;

const unreservedFreePort = async (): Promise<number> => {
  for (;;) {
    const port = await freePort();
    if (!RESERVED_PORTS.has(port)) {
      return port;
    }
  }
};

/** Requests against an instance with any bearer token (a second admin, a reviewer, a delivery reader). */
export const createClient = (url: string, token: string, workspaceKey?: string): InstanceClient => {
  const request = async <T>(path: string, init: RequestInit = {}): Promise<InstanceAnswer<T>> => {
    const response = await fetch(`${url}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(workspaceKey ? { [WORKSPACE_HEADER]: workspaceKey } : {}),
        ...(typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    const text = await response.text();
    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: response.status, body: body as T };
  };
  const withBody =
    (method: string) =>
    <T>(path: string, body?: unknown) =>
      request<T>(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return {
    request,
    get: (path) => request(path),
    post: withBody('POST'),
    put: withBody('PUT'),
    patch: withBody('PATCH'),
    delete: (path) => request(path, { method: 'DELETE' }),
  };
};

const expectStatus = <T>(answer: InstanceAnswer<T>, status: number, what: string): T => {
  if (answer.status !== status) {
    throw new Error(`${what}: expected ${status}, got ${answer.status} ${JSON.stringify(answer.body)}`);
  }
  return answer.body;
};

/** Undo steps for one instance, run newest first (server before database). */
type Cleanup = { label: string; run: () => Promise<void> };

const runCleanups = async (instanceName: string, cleanups: Cleanup[]): Promise<Error[]> => {
  const errors: Error[] = [];
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop() as Cleanup;
    try {
      await cleanup.run();
    } catch (error) {
      errors.push(new Error(`instance ${instanceName}: ${cleanup.label} failed`, { cause: error }));
    }
  }
  return errors;
};

/** The server answers /api/ready (database reachable, migrations current). */
const waitUntilReady = (url: string, name: string) =>
  waitFor(
    async () => {
      const response = await fetch(`${url}/api/ready`).catch(() => undefined);
      await response?.body?.cancel();
      return response?.status === 200;
    },
    { timeoutMs: STARTUP_TIMEOUT_MS, intervalMs: 50, description: `instance ${name} to answer /api/ready` },
  );

/**
 * A clone carries the template's `system_versions.item_id_key` and `schema_id`; real servers never share them.
 * Clears the key and lets the product's first-boot path write a new one (`ensureItemIdKey`, as startup does),
 * and gives the instance a new schema ID (the migration's default would; nothing writes it at runtime).
 */
const giveOwnIdentity = async (db: Database): Promise<void> => {
  await db.updateTable('system_versions').set({ item_id_key: null, schema_id: randomUUID() }).execute();
  await ensureItemIdKey(db);
};

const startInstance = async (
  spec: InstanceSpec,
  sharedEnv: Record<string, string>,
  cleanups: Cleanup[],
): Promise<TestInstance> => {
  const database = await createTestDatabase({ poolMax: 2 });
  cleanups.push({ label: `drop database ${database.name}`, run: database.drop });
  await giveOwnIdentity(database.db);
  const mediaPath = mkdtempSync(join(tmpdir(), `shapio-instance-${spec.name}-`));
  cleanups.push({
    label: `remove ${mediaPath}`,
    run: async () => rmSync(mediaPath, { recursive: true, force: true }),
  });

  const port = await unreservedFreePort();
  const url = `http://127.0.0.1:${port}`;
  const server = await spawnServer({
    DATABASE_URL: database.url,
    MIGRATE_ON_START: 'false',
    RATE_LIMIT_MAX: '1000000',
    MEDIA_PATH: mediaPath,
    SESSION_SECRET: randomBytes(32).toString('hex'),
    WORKER_POLL_INTERVAL_MS: '100',
    PORT: String(port),
    PUBLIC_URL: url,
    ...sharedEnv,
    ...spec.env,
  });
  cleanups.push({
    label: `stop server pid ${server.pid}`,
    run: async () => {
      await server.stop('SIGTERM');
    },
  });
  await waitUntilReady(server.url, spec.name);

  const db: Database = database.db;
  // The server seeds the built-in roles at startup.
  const token = await waitFor(async () => createRoleToken(db, 'owner').catch(() => undefined), {
    description: `the owner role on instance ${spec.name} (seeded at startup)`,
  });
  const owner = await createAdmin(db, { roleKeys: ['owner'] });
  const client = createClient(server.url, token);
  const workspaces = expectStatus(
    await client.get<CreatedWorkspace[]>('/api/admin/workspaces'),
    200,
    `list workspaces on ${spec.name}`,
  );
  const primary = workspaces.find((workspace) => workspace.isPrimary);
  if (!primary) {
    throw new Error(`instance ${spec.name} has no primary workspace`);
  }

  return {
    name: spec.name,
    url: server.url,
    server,
    database: { name: database.name, url: database.url, db },
    owner,
    token,
    workspaceKey: primary.key,
    client,
    clientFor: (workspaceKey) => createClient(server.url, token, workspaceKey),
    createWorkspace: async (key, name = key) =>
      expectStatus(
        await client.post<CreatedWorkspace>('/api/admin/workspaces', { key, name }),
        201,
        `create workspace ${key} on ${spec.name}`,
      ),
  };
};

const toError = (value: unknown): Error => (value instanceof Error ? value : new Error(String(value)));

const throwAll = (errors: Error[], what: string) => {
  const [first] = errors;
  if (errors.length === 1 && first) {
    throw first;
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, what);
  }
};

/**
 * Starts one server per spec, in parallel, each with its own database, media folder, port and
 * SESSION_SECRET, migrated (cloned from the migrated template), with an owner admin and an owner API token.
 * If any instance fails to start, everything already created is removed before the error is thrown.
 */
export const startInstances = async (
  specs: ReadonlyArray<InstanceSpec>,
  { env = {} }: StartInstancesOptions = {},
): Promise<TestInstances> => {
  const names = specs.map((spec) => spec.name);
  if (new Set(names).size !== names.length) {
    throw new Error(`instance names must be unique: ${names.join(', ')}`);
  }
  const cleanupsByName = new Map(specs.map((spec) => [spec.name, [] as Cleanup[]]));
  let tornDown: Promise<void> | undefined;
  const teardown = () => {
    tornDown ??= (async () => {
      const results = await Promise.all(
        [...cleanupsByName].map(([name, cleanups]) => runCleanups(name, cleanups)),
      );
      throwAll(results.flat(), 'tearing down test instances failed');
    })();
    return tornDown;
  };

  const started = await Promise.allSettled(
    specs.map((spec) => startInstance(spec, env, cleanupsByName.get(spec.name) ?? [])),
  );
  const failures = started.flatMap((result) =>
    result.status === 'rejected' ? [toError(result.reason)] : [],
  );
  if (failures.length > 0) {
    await teardown().catch((error: unknown) => failures.push(toError(error)));
    throwAll(failures, 'starting test instances failed');
  }
  const all = started.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  return {
    all,
    get: (name) => {
      const instance = all.find((candidate) => candidate.name === name);
      if (!instance) {
        throw new Error(`no test instance named ${name}`);
      }
      return instance;
    },
    teardown,
  };
};

/** Registers beforeAll/afterAll hooks; read `.current` inside tests. */
export const useInstances = (
  specs: ReadonlyArray<InstanceSpec>,
  options: StartInstancesOptions = {},
  timeoutMs = 120_000,
) => {
  const handle = {} as { current: TestInstances };
  beforeAll(async () => {
    handle.current = await startInstances(specs, options);
  }, timeoutMs);
  afterAll(async () => {
    await handle.current?.teardown();
  }, timeoutMs);
  return handle;
};
