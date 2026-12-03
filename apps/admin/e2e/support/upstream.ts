import { spawn, type ChildProcess } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { request as playwrightRequest, type APIRequestContext } from '@playwright/test';
import { ARTIFACTS_DIR, E2E_PORT, RUN_ID } from './constants';
import { createDatabase, databaseUrlOf, dropDatabase } from './testDatabases';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const API_DIR = join(REPO_ROOT, 'apps', 'api');
/** Ports other local tools use (dev servers, docs, starters): never taken by a test server. */
const RESERVED_PORTS = new Set([3000, 4300, 4321, 4330, 4331, 4421, 5173]);
const STARTUP_TIMEOUT_MS = 60_000;
const POLL_MS = 250;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isPortFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });

const freePort = async () => {
  for (;;) {
    const port = randomInt(20_000, 40_000);
    if (port !== E2E_PORT && !RESERVED_PORTS.has(port) && (await isPortFree(port))) {
      return port;
    }
  }
};

/** A second Shapio server: the instance the e2e server pulls change sets from (plan promotion). */
export type Upstream = {
  /** e.g. http://127.0.0.1:31234 (its PUBLIC_URL; no BASE_PATH). */
  url: string;
  /** Signed in as its owner (cookies), for `upstreamRequest`. */
  request: APIRequestContext;
  stop: () => Promise<void>;
};

const waitForExit = (child: ChildProcess, timeoutMs: number) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });

/** Polls the server's setup status until it answers (it migrates its new database first). */
const waitUntilServing = async (request: APIRequestContext, child: ChildProcess, logPath: string) => {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`The upstream server exited with ${child.exitCode}; see ${logPath}`);
    }
    const answered = await request
      .get('/api/admin/setup')
      .then((response) => response.ok())
      .catch(() => false);
    if (answered) {
      return;
    }
    await sleep(POLL_MS);
  }
  throw new Error(`The upstream server did not start within ${STARTUP_TIMEOUT_MS} ms; see ${logPath}`);
};

/**
 * Starts the API from source as a second instance with its own database (beside the run's, on the same
 * TEST_DATABASE_URL), media folder and port, completes its first-run setup and signs its owner in.
 * `stop` ends the process and drops its database; call it in `afterAll`.
 */
export const startUpstream = async (owner: {
  name: string;
  email: string;
  password: string;
}): Promise<Upstream> => {
  const database = `${RUN_ID.replace(/[^A-Za-z0-9]+/g, '_').toLowerCase()}_upstream`;
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  mkdirSync(ARTIFACTS_DIR, { recursive: true });
  await createDatabase(database);
  const logPath = join(ARTIFACTS_DIR, 'upstream.log');
  const log = createWriteStream(logPath);
  const child = spawn(process.execPath, ['--conditions=@shapio/source', '--import', 'tsx', 'src/main.ts'], {
    cwd: API_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_URL: url,
      DATABASE_URL: databaseUrlOf(database),
      MIGRATE_ON_START: 'true',
      LOG_LEVEL: 'info',
      LOG_PRETTY: 'false',
      RATE_LIMIT_MAX: '5000',
      EMAIL_TRANSPORT: 'console',
      MEDIA_PATH: join(ARTIFACTS_DIR, 'upstream-media'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  const request = await playwrightRequest.newContext({ baseURL: url });
  const stop = async () => {
    await request.dispose();
    child.kill('SIGTERM');
    await waitForExit(child, 5_000);
    log.end();
    await dropDatabase(database);
  };
  try {
    await waitUntilServing(request, child, logPath);
    const setup = await request.post('/api/admin/setup', {
      data: { name: owner.name, email: owner.email, password: owner.password, workspaceName: 'Main' },
    });
    if (!setup.ok()) {
      throw new Error(`Upstream setup failed: ${setup.status()} ${await setup.text()}`);
    }
    const login = await request.post('/api/admin/auth/login', {
      data: { email: owner.email, password: owner.password },
    });
    if (!login.ok()) {
      throw new Error(`Upstream sign-in failed: ${login.status()} ${await login.text()}`);
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return { url, request, stop };
};

/** A cookie-authenticated write on the upstream with its CSRF token; throws with the body on failure. */
export const upstreamRequest = async <T>(
  upstream: Upstream,
  method: 'POST' | 'PUT' | 'PATCH',
  path: string,
  data?: unknown,
): Promise<T> => {
  const csrf = (await (await upstream.request.get('/api/admin/auth/csrf')).json()) as { csrfToken: string };
  const response = await upstream.request.fetch(`/api/admin${path}`, {
    method,
    headers: { 'x-csrf-token': csrf.csrfToken },
    ...(data === undefined ? {} : { data }),
  });
  if (!response.ok()) {
    throw new Error(
      `${method} ${path} on the upstream answered ${response.status()}: ${await response.text()}`,
    );
  }
  return (await response.json()) as T;
};
