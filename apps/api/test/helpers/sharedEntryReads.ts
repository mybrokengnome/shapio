import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { DefaultQueryExecutor, type CompiledQuery } from 'kysely';
import { SHARED_ENTRIES_FAN_OUT_JOB } from '../../src/constants/sharedEntries.js';
import { SITE_HEADER, PRIMARY_SITE_ID } from '../../src/constants/sites.js';
import type { Database } from '../../src/db/index.js';
import {
  CONTENT_HEALTH_JOBS,
  contentHealthOutboxSubscriber,
  createContentHealthJobHandlers,
} from '../../src/jobs/contentHealth.js';
import { createJobHandlers, createSharedEntriesJobHandlers } from '../../src/jobs/handlers/index.js';
import { createWorker } from '../../src/jobs/worker.js';
import { APP_ROLE_IDS } from '../../src/permissions/appRoles.js';
import * as publicationsRepository from '../../src/repositories/publications.js';
import { createAdmin, login, type TestSession } from './adminIdentity.js';
import { setPublicGrants } from './appUsers.js';
import {
  createDefinition,
  createRole,
  expectStatus,
  fieldIdOf,
  type EntryBody,
  type GrantSpec,
  type ModelBody,
} from './content.js';
import { createTestApp, type TestApp } from './createTestApp.js';
import { GRAPHQL_ENV } from './graphql.js';
import { createPng, uploadAsset, type MediaAssetBody } from './media.js';
import { drainJobs } from './publishing.js';
import type { SchemaClient } from './schemaAdmin.js';
import { silentLogger } from './silentLogger.js';
import type { TestDatabase } from './testDatabase.js';

/**
 * A home workspace (the primary one, `default`) and a reading workspace (`blog`) for shared entries' reads
 * (plan shared-content, WP5), with a third workspace (`other`). Homes are set through
 * `PUT /api/admin/models/:id/home`, and every snapshot link comes from the real `sharedEntries.fanOut` job,
 * run with the content health jobs by a worker the world owns (`runJobs`), waiting on the job and outbox
 * tables, never on time.
 *
 * In the home: `author` (homed; `name`, `bio`, a private `avatar`, `featuredPages` relating to the home's
 * pages), `settings` (a homed singleton), `page` (not homed). Ada is published with an unpublished draft edit,
 * Bob is published, "Draft only" was never published. In the reader: posts relating to authors (`author`)
 * and to any entry (`related`).
 */
export type SharedWorld = {
  testApp: TestApp;
  owner: TestSession;
  /** The owner's admin user ID (the home's entries are theirs). */
  ownerId: string;
  blogId: string;
  otherId: string;
  models: { author: ModelBody; settings: ModelBody; page: ModelBody; post: ModelBody };
  entries: { ada: string; bob: string; draftOnly: string; page: string; settings: string };
  avatar: MediaAssetBody;
  /** The owner's schema client (definitions are created on the home). */
  schema: SchemaClient;
  /** Admin requests as the owner on a workspace (the home when left out). */
  admin: (
    method: InjectOptions['method'],
    url: string,
    payload?: unknown,
    site?: string,
  ) => Promise<LightMyRequestResponse>;
  createEntry: (modelKey: string, data: Record<string, unknown>, site?: string) => Promise<string>;
  update: (modelKey: string, id: string, data: Record<string, unknown>, site?: string) => Promise<void>;
  publish: (modelKey: string, id: string, site?: string) => Promise<void>;
  unpublish: (modelKey: string, id: string, site?: string) => Promise<void>;
  /** A delivery token of a workspace whose role has these grants. */
  token: (site: string, grants: readonly GrantSpec[]) => Promise<string>;
  get: (url: string, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
  /** Sets (or clears) a type's home through the home route, then runs the fan-out it queues. */
  setHome: (modelId: string, homeSiteId: string | null) => Promise<void>;
  /**
   * Runs the queued fan-out (and health) jobs, then answers the reader's current number: linked by the fan-out
   * to the home's latest number whenever a shared entry changed since the last run.
   */
  linkReader: (siteId?: string) => Promise<number>;
  /** Runs every queued fan-out and content health job, and dispatches the outbox, until none is left. */
  runJobs: () => Promise<void>;
  currentSeq: (siteId: string) => Promise<number>;
  close: () => Promise<void>;
};

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** The client `createDefinition` needs, as the owner's session on the home. */
const sessionClient = (testApp: TestApp, owner: TestSession): SchemaClient => {
  const request = (options: InjectOptions) =>
    testApp.app.inject({ ...options, headers: { ...owner.headers, ...options.headers } });
  return {
    request,
    get: (url) => request({ method: 'GET', url }),
    post: (url, payload) => request({ method: 'POST', url, payload: payload as InjectOptions['payload'] }),
    put: (url, payload) => request({ method: 'PUT', url, payload: payload as InjectOptions['payload'] }),
    delete: (url) => request({ method: 'DELETE', url }),
  };
};

export const createSharedWorld = async (database: TestDatabase): Promise<SharedWorld> => {
  const mediaPath = mkdtempSync(join(tmpdir(), 'shapio-shared-entries-'));
  const testApp = await createTestApp(database, {
    schemaListen: false,
    env: { ...GRAPHQL_ENV, MEDIA_PATH: mediaPath },
  });
  const { db } = database;
  const ownerAdmin = await createAdmin(db);
  const owner = await login(testApp.app, ownerAdmin);
  const admin: SharedWorld['admin'] = (method, url, payload, site) =>
    testApp.app.inject({
      method,
      url,
      headers: { ...owner.headers, ...(site ? { [SITE_HEADER]: site } : {}) },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  const siteId = async (key: string) =>
    expectStatus(
      await admin('POST', '/api/admin/sites', { key, name: key[0]?.toUpperCase() + key.slice(1) }),
      201,
    ).json<{
      id: string;
    }>().id;
  const blogId = await siteId('blog');
  const otherId = await siteId('other');

  const client = sessionClient(testApp, owner);
  const shared = (definition: Record<string, unknown>) =>
    createDefinition(client, definition, 'models', 'network');
  const page = await shared({
    kind: 'collection',
    apiKey: 'page',
    label: 'Page',
    fields: [{ apiKey: 'title', label: 'Title', type: 'string' }],
  });
  const author = await shared({
    kind: 'collection',
    apiKey: 'author',
    label: 'Author',
    fields: [
      { apiKey: 'name', label: 'Name', type: 'string', filterable: true },
      { apiKey: 'bio', label: 'Bio', type: 'string' },
      { apiKey: 'avatar', label: 'Avatar', type: 'media' },
      {
        apiKey: 'featuredPages',
        label: 'Featured pages',
        type: 'relation',
        settings: { target: page.definition.id, cardinality: 'many' },
      },
    ],
  });
  const settings = await shared({
    kind: 'singleton',
    apiKey: 'settings',
    label: 'Settings',
    fields: [{ apiKey: 'siteName', label: 'Site name', type: 'string' }],
  });
  const post = await shared({
    kind: 'collection',
    apiKey: 'post',
    label: 'Post',
    fields: [
      { apiKey: 'title', label: 'Title', type: 'string', filterable: true },
      {
        apiKey: 'author',
        label: 'Author',
        type: 'relation',
        settings: { target: author.definition.id, cardinality: 'one' },
      },
      {
        apiKey: 'related',
        label: 'Related',
        type: 'relation',
        settings: { target: '*', cardinality: 'many' },
      },
    ],
  });

  const createEntry: SharedWorld['createEntry'] = async (modelKey, data, site) =>
    expectStatus(
      await admin('POST', `/api/admin/content/${modelKey}`, { locale: 'en', data }, site),
      201,
    ).json<EntryBody>().id;
  const update: SharedWorld['update'] = async (modelKey, id, data, site) => {
    const current = expectStatus(
      await admin('GET', `/api/admin/content/${modelKey}/${id}`, undefined, site),
      200,
    ).json<EntryBody>();
    expectStatus(
      await admin(
        'PUT',
        `/api/admin/content/${modelKey}/${id}`,
        { locale: 'en', expectedVersion: current.version, data },
        site,
      ),
      200,
    );
  };
  const publish: SharedWorld['publish'] = async (modelKey, id, site) => {
    expectStatus(
      await admin('POST', `/api/admin/content/${modelKey}/${id}/publish`, { locales: ['en'] }, site),
      200,
    );
  };
  const unpublish: SharedWorld['unpublish'] = async (modelKey, id, site) => {
    expectStatus(
      await admin('POST', `/api/admin/content/${modelKey}/${id}/unpublish`, { locales: ['en'] }, site),
      200,
    );
  };

  const avatar = await uploadAsset(testApp.app, owner.headers, {
    file: await createPng(32, 32),
    filename: 'ada.png',
    mimeType: 'image/png',
    visibility: 'private',
  });
  const pageId = await createEntry('page', { title: 'Home page' });
  await publish('page', pageId);
  const ada = await createEntry('author', {
    name: 'Ada',
    bio: 'Ada bio',
    avatar: avatar.id,
    featuredPages: [pageId],
  });
  await publish('author', ada);
  await update('author', ada, { name: 'Ada (draft edit)' });
  const bob = await createEntry('author', { name: 'Bob' });
  await publish('author', bob);
  const draftOnly = await createEntry('author', { name: 'Draft only' });
  const settingsId = await createEntry('settings', { siteName: 'Home settings' });
  await publish('settings', settingsId);

  const worker = createWorker({
    db,
    handlers: createJobHandlers([
      ...createSharedEntriesJobHandlers({ db }),
      ...createContentHealthJobHandlers({ db, staleDays: 14, log: silentLogger }),
    ]),
    subscribers: [contentHealthOutboxSubscriber],
    workerId: `test-${randomUUID()}`,
    concurrency: 2,
    pollIntervalMs: 20,
    leaseMs: 10_000,
    log: silentLogger,
  });
  const runJobs: SharedWorld['runJobs'] = async () => {
    await drainJobs(worker, db, {
      types: [SHARED_ENTRIES_FAN_OUT_JOB, ...Object.values(CONTENT_HEALTH_JOBS)],
    });
    const dead = await db
      .selectFrom('jobs')
      .select(['type', 'last_error'])
      .where('type', '=', SHARED_ENTRIES_FAN_OUT_JOB)
      .where('status', '=', 'dead')
      .execute();
    if (dead.length > 0) {
      throw new Error(`A fan-out job failed: ${JSON.stringify(dead)}`);
    }
  };

  const setHome: SharedWorld['setHome'] = async (modelId, homeSiteId) => {
    const current = expectStatus(await admin('GET', `/api/admin/models/${modelId}`), 200).json<ModelBody>();
    expectStatus(
      await admin('PUT', `/api/admin/models/${modelId}/home`, {
        siteId: homeSiteId,
        version: current.version,
      }),
      200,
    );
    await runJobs();
  };
  await setHome(author.definition.id, PRIMARY_SITE_ID);
  await setHome(settings.definition.id, PRIMARY_SITE_ID);

  const currentSeq = (site: string) => publicationsRepository.currentSeq(site, db);
  const linkReader: SharedWorld['linkReader'] = async (reader = blogId) => {
    await runJobs();
    return currentSeq(reader);
  };

  const token: SharedWorld['token'] = async (site, grants) => {
    const roleId = await createRole(db, 'delivery', grants);
    const created = await admin('POST', '/api/admin/tokens', { name: `token ${roleId}`, roleId }, site);
    return expectStatus(created, 201).json<{ token: string }>().token;
  };

  // Anonymous readers of the blog: the public role, bound to it, reads posts and authors.
  await setPublicGrants(db, [
    { action: 'read', modelId: post.definition.id },
    { action: 'read', modelId: author.definition.id, fieldIds: [fieldIdOf(author, 'name')] },
  ]);
  expectStatus(
    await admin('PUT', `/api/admin/sites/${blogId}/app-roles`, {
      public: [APP_ROLE_IDS.public],
      authenticated: [],
    }),
    200,
  );

  return {
    testApp,
    owner,
    ownerId: ownerAdmin.id,
    blogId,
    otherId,
    models: { author, settings, page, post },
    entries: { ada, bob, draftOnly, page: pageId, settings: settingsId },
    avatar,
    schema: client,
    admin,
    createEntry,
    update,
    publish,
    unpublish,
    token,
    get: (url, headers = {}) => testApp.app.inject({ method: 'GET', url, headers }),
    setHome,
    linkReader,
    runJobs,
    currentSeq,
    close: async () => {
      await worker.stop(1000);
      await testApp.app.close();
      rmSync(mediaPath, { recursive: true, force: true });
    },
  };
};

/** Every grant a full reader of the blog needs. */
export const fullReadGrants = (world: Pick<SharedWorld, 'models'>): GrantSpec[] =>
  Object.values(world.models).map((model) => ({ action: 'read' as const, modelId: model.definition.id }));

type ExecuteQuery = (this: unknown, query: CompiledQuery, ...rest: unknown[]) => Promise<unknown>;

/**
 * The SQL of every statement one call runs (as `requestQueries.int.test.ts` records them): BEGIN and COMMIT
 * go through the driver and are not counted.
 */
export const statementsOf = async (send: () => Promise<unknown>): Promise<string[]> => {
  const base = Object.getPrototypeOf(DefaultQueryExecutor.prototype) as { executeQuery: ExecuteQuery };
  const original = base.executeQuery;
  const statements: string[] = [];
  base.executeQuery = function (query, ...rest) {
    statements.push(query.sql);
    return original.call(this, query, ...rest);
  };
  try {
    await send();
    return statements;
  } finally {
    base.executeQuery = original;
  }
};

export type { Database };
