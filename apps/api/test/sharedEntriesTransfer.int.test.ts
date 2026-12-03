import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliIo } from '@shapio/cli';
import { REMOTE_COMMANDS } from '@shapio/cli';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRIMARY_SITE_ID, SITE_HEADER } from '../src/constants/sites.js';
import { createContentPorts } from '../src/content/ports.js';
import type { EntryRecord } from '../src/content/transfer/format.js';
import { importEntry } from '../src/content/transfer/importEntry.js';
import { createTransferJobHandlers } from '../src/content/transfer/job.js';
import { createJobHandlers } from '../src/jobs/handlers/index.js';
import { createWorker, type Worker } from '../src/jobs/worker.js';
import { loadSnapshot } from '../src/schema/loadSnapshot.js';
import { createSchemaJobHandlers } from '../src/schema/planner/changeJob.js';
import { createDefinition, expectStatus, type EntryBody, type ModelBody } from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { silentLogger } from './helpers/silentLogger.js';
import { createTestDatabase, type TestDatabase } from './helpers/testDatabase.js';

/**
 * Transfer and shared entries (plan shared-content D9): an export of a reading workspace carries its links to
 * home entries by ID, never the home's entries; an import into a workspace that is not the type's home refuses
 * entries of a homed type in the plan, before anything is written; an import into the home works as before;
 * relation values to home entries are checked against this instance's home. The definition records carry the
 * home's key for information, and an import never sets a home.
 */

type BundleLine = { type: string } & Record<string, unknown>;

type Instance = {
  database: TestDatabase;
  testApp: TestApp;
  url: string;
  token: string;
  admin: SchemaClient;
  worker: Worker;
};

const runCli = async (name: 'export' | 'import', args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (text) => out.push(text), stderr: (text) => err.push(text), env: {} };
  const command = REMOTE_COMMANDS[name];
  if (!command) {
    throw new Error(`No ${name} command`);
  }
  const code = await command.run(args, io);
  return { code, stdout: out.join(''), stderr: err.join('') };
};

const readLines = async (path: string) =>
  (await readFile(path, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as BundleLine);

const writeLines = (path: string, lines: readonly BundleLine[]) =>
  writeFile(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);

const startInstance = async (): Promise<Instance> => {
  const database = await createTestDatabase();
  const testApp = await createTestApp(database, { schemaListen: false });
  await testApp.app.listen({ host: '127.0.0.1', port: 0 });
  const token = await createRoleToken(database.db);
  const { db } = database;
  const worker = createWorker({
    db,
    handlers: createJobHandlers([
      ...createTransferJobHandlers({ db, storage: testApp.app.mediaStorage }),
      ...createSchemaJobHandlers({ db, ports: createContentPorts(db) }),
    ]),
    workerId: `test-${randomUUID()}`,
    concurrency: 2,
    pollIntervalMs: 50,
    leaseMs: 30_000,
    log: silentLogger,
  });
  worker.start();
  const admin = schemaClient(testApp.app, token);
  expectStatus(await admin.post('/api/admin/sites', { key: 'blog', name: 'Blog' }), 201);
  return {
    database,
    testApp,
    url: `http://127.0.0.1:${(testApp.app.server.address() as AddressInfo).port}`,
    token,
    admin,
    worker,
  };
};

const stopInstance = async (instance: Instance | undefined) => {
  await instance?.worker.stop(5000);
  await instance?.testApp.app.close();
  await instance?.database.drop();
};

/** Requests as the instance's admin on one workspace. */
const on = (instance: Instance, site: string) => {
  const request = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
    instance.testApp.app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${instance.token}`, [SITE_HEADER]: site },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  return {
    get: (url: string) => request('GET', url),
    post: (url: string, payload: unknown) => request('POST', url, payload),
    put: (url: string, payload: unknown) => request('PUT', url, payload),
  };
};

const createPublished = async (instance: Instance, site: string, modelKey: string, data: unknown) =>
  expectStatus(
    await on(instance, site).post(`/api/admin/content/${modelKey}`, { locale: 'en', data, publish: true }),
    201,
  ).json<EntryBody>().id;

/** Sets the author type's home through the real route. */
const setHome = async (instance: Instance, modelId: string, siteId: string) => {
  const model = expectStatus(await instance.admin.get(`/api/admin/models/${modelId}`), 200).json<ModelBody>();
  expectStatus(
    await instance.admin.put(`/api/admin/models/${modelId}/home`, { siteId, version: model.version }),
    200,
  );
};

const exportSite = async (instance: Instance, site: string, path: string) => {
  const result = await runCli('export', [
    '--url',
    instance.url,
    '--token',
    instance.token,
    '--site',
    site,
    path,
  ]);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  return readLines(path);
};

const importSite = (instance: Instance, site: string, path: string, dryRun = false) =>
  runCli('import', [
    '--url',
    instance.url,
    '--token',
    instance.token,
    '--site',
    site,
    ...(dryRun ? ['--dry-run'] : []),
    path,
  ]);

describe('transfer of shared entries and the links to them', { timeout: 120_000 }, () => {
  let workdir: string;
  let source: Instance | undefined;
  let copy: Instance | undefined;
  const ids = { author: '', post: '', ada: '', bob: '', withAda: '', withBob: '' };
  const bundles = { home: '', blog: '', homeLater: '', blogLater: '' };
  let homeLines: BundleLine[];
  let blogLines: BundleLine[];

  const entryIdsOf = (lines: readonly BundleLine[]) =>
    lines.filter((line) => line.type === 'entry').map((line) => String(line.id));

  beforeAll(async () => {
    workdir = await mkdtemp(join(tmpdir(), 'shapio-shared-transfer-'));
    source = await startInstance();
    const shared = (definition: Record<string, unknown>) =>
      createDefinition((source as Instance).admin, definition, 'models', 'network');
    const author = await shared({
      kind: 'collection',
      apiKey: 'author',
      label: 'Author',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
    });
    ids.author = author.definition.id;
    ids.post = (
      await shared({
        kind: 'collection',
        apiKey: 'post',
        label: 'Post',
        fields: [
          { apiKey: 'title', label: 'Title', type: 'string' },
          {
            apiKey: 'author',
            label: 'Author',
            type: 'relation',
            settings: { target: ids.author, cardinality: 'one' },
          },
        ],
      })
    ).definition.id;
    await setHome(source, ids.author, PRIMARY_SITE_ID);
    ids.ada = await createPublished(source, 'default', 'author', { name: 'Ada' });
    ids.withAda = await createPublished(source, 'blog', 'post', { title: 'With Ada', author: ids.ada });
    bundles.home = join(workdir, 'home.ndjson');
    bundles.blog = join(workdir, 'blog.ndjson');
    homeLines = await exportSite(source, 'default', bundles.home);
    blogLines = await exportSite(source, 'blog', bundles.blog);

    // Later: a second author in the home and a blog post linking to it, exported again.
    ids.bob = await createPublished(source, 'default', 'author', { name: 'Bob' });
    ids.withBob = await createPublished(source, 'blog', 'post', { title: 'With Bob', author: ids.bob });
    bundles.homeLater = join(workdir, 'home-later.ndjson');
    bundles.blogLater = join(workdir, 'blog-later.ndjson');
    await exportSite(source, 'default', bundles.homeLater);
    await exportSite(source, 'blog', bundles.blogLater);
  });

  afterAll(async () => {
    await stopInstance(source);
    await stopInstance(copy);
    await rm(workdir, { recursive: true, force: true });
  });

  it("exports a reading workspace's links to home entries by ID, never the home's entries", () => {
    expect(entryIdsOf(blogLines)).toEqual([ids.withAda]);
    const post = blogLines.find((line) => line.id === ids.withAda) as unknown as EntryRecord;
    expect(post.heads.every((head) => Object.values(head.data).includes(ids.ada))).toBe(true);
    expect(entryIdsOf(homeLines)).toEqual([ids.ada]);
    // The definition records name the home by key, for information; other definitions carry none.
    const definitions = blogLines.filter((line) => line.type === 'definition');
    const homeOf = (id: string) =>
      definitions.find((line) => (line.definition as { id: string }).id === id)?.home;
    expect(homeOf(ids.author)).toBe('default');
    expect(homeOf(ids.post)).toBeUndefined();
  });

  it('refuses entries of a homed type in the plan of an import into another workspace, writing nothing', async () => {
    const instance = source as Instance;
    const ada = homeLines.find((line) => line.id === ids.ada) as unknown as EntryRecord;
    // The home's own entry, and the same entry under a new ID: the same answer for both (no oracle).
    const fresh: EntryRecord = {
      ...ada,
      id: randomUUID(),
      revisions: ada.revisions.map((revision) => ({ ...revision, id: randomUUID(), parentRevisionId: null })),
    };
    const revisionIds = new Map(
      ada.revisions.map((revision, index) => [revision.id, fresh.revisions[index]?.id]),
    );
    fresh.heads = ada.heads.map((head) => ({
      ...head,
      revisionId: revisionIds.get(head.revisionId) as string,
    }));
    const intruder = join(workdir, 'intruder.ndjson');
    const end = blogLines.find((line) => line.type === 'end') as unknown as {
      counts: Record<string, number>;
    };
    await writeLines(intruder, [
      ...blogLines.filter((line) => line.type !== 'end'),
      ada,
      fresh,
      {
        type: 'end',
        counts: {
          ...end.counts,
          entry: (end.counts.entry ?? 0) + 2,
          revision: (end.counts.revision ?? 0) + ada.revisions.length * 2,
        },
      },
    ]);
    const entriesBefore = await instance.database.db
      .selectFrom('entries')
      .select(['id', 'site_id'])
      .execute();

    const planned = await importSite(instance, 'blog', intruder, true);
    expect(planned.code, `${planned.stdout}\n${planned.stderr}`).toBe(1);
    for (const id of [ids.ada, fresh.id]) {
      expect(planned.stdout).toContain(
        `! entry ${id} (author): Shared entries are edited in their home workspace (import them there; this workspace links to them)`,
      );
    }
    expect(planned.stdout).toContain('author: 0 added, 0 updated, 0 unchanged, 2 conflicting');
    const refused = await importSite(instance, 'blog', intruder);
    expect(refused.code, refused.stdout).toBe(1);
    expect(refused.stdout).toContain('2 conflict(s): the import would be refused');
    expect(await instance.database.db.selectFrom('entries').select(['id', 'site_id']).execute()).toEqual(
      expect.arrayContaining(entriesBefore),
    );
    expect(
      await instance.database.db.selectFrom('entries').select('id').where('id', '=', fresh.id).execute(),
    ).toEqual([]);

    // The entry step itself refuses too, before any row is written (a single-entry retry inserts rows).
    const blog = await instance.database.db
      .selectFrom('sites')
      .select('id')
      .where('key', '=', 'blog')
      .executeTakeFirstOrThrow();
    const snapshot = (await loadSnapshot(instance.database.db)).forSite(blog.id);
    await expect(
      importEntry(
        { db: instance.database.db, actor: { kind: 'system', component: 'test' }, siteId: blog.id },
        snapshot,
        fresh,
      ),
    ).rejects.toMatchObject({ code: 'TRANSFER_ENTRY_CONFLICT', details: { reason: 'sharedEntryHome' } });
    expect(
      await instance.database.db.selectFrom('entries').select('id').where('id', '=', fresh.id).execute(),
    ).toEqual([]);
  });

  it('restores the home, then the reading workspace, onto a fresh copy with every link to a home entry', async () => {
    // One instance at a time: repositories default to the process's one database handle (`setDb`).
    await stopInstance(source);
    source = undefined;
    copy = await startInstance();
    const instance = copy;
    const home = await importSite(instance, 'default', bundles.home);
    expect(home, `${home.stdout}\n${home.stderr}`).toMatchObject({ code: 0 });
    // An import never sets a home: the owner sets it on this instance.
    const imported = expectStatus(await instance.admin.get(`/api/admin/models/${ids.author}`), 200).json<{
      home: unknown;
    }>();
    expect(imported.home).toBeNull();
    await setHome(instance, ids.author, PRIMARY_SITE_ID);

    const blog = await importSite(instance, 'blog', bundles.blog);
    expect(blog, `${blog.stdout}\n${blog.stderr}`).toMatchObject({ code: 0 });
    expect(blog.stdout).toContain('Entries: 1 added, 0 updated, 0 unchanged, 0 conflicting');
    const post = expectStatus(
      await on(instance, 'blog').get(`/api/admin/content/post/${ids.withAda}?locale=en`),
      200,
    ).json<EntryBody>();
    expect(post).toMatchObject({ status: 'published', data: { title: 'With Ada', author: ids.ada } });
    const delivered = expectStatus(
      await on(instance, 'blog').get(`/api/content/posts/${ids.withAda}?populate=author`),
      200,
    ).json<{ data: { author: { name: string } | null } }>();
    expect(delivered.data.author?.name).toBe('Ada');
  });

  it('reports a link to a home entry this instance lacks, then imports it once the home has it', async () => {
    const instance = copy as Instance;
    const missing = await importSite(instance, 'blog', bundles.blogLater);
    expect(missing.code, missing.stdout).toBe(1);
    expect(missing.stderr).toContain(`! ${ids.withBob}: CONTENT_INVALID`);
    expect(missing.stderr).toContain('RELATION_TARGET_MISSING');
    expect((await on(instance, 'blog').get(`/api/admin/content/post/${ids.withBob}`)).statusCode).toBe(404);

    // The home imports into the home while the type is homed there, then the reading workspace follows.
    const home = await importSite(instance, 'default', bundles.homeLater);
    expect(home, `${home.stdout}\n${home.stderr}`).toMatchObject({ code: 0 });
    expect(home.stdout).toContain('author: 1 added, 0 updated, 1 unchanged, 0 conflicting');
    const blog = await importSite(instance, 'blog', bundles.blogLater);
    expect(blog, `${blog.stdout}\n${blog.stderr}`).toMatchObject({ code: 0 });
    const delivered = expectStatus(
      await on(instance, 'blog').get(`/api/content/posts/${ids.withBob}?populate=author`),
      200,
    ).json<{ data: { author: { name: string } | null } }>();
    expect(delivered.data.author?.name).toBe('Bob');
  });
});

/** The same entry under new entry and revision IDs, with `swap` applied to its stored data. */
const renamed = (entry: EntryRecord, swap: (data: Record<string, unknown>) => Record<string, unknown>) => {
  const revisionIds = new Map(entry.revisions.map((revision) => [revision.id, randomUUID()]));
  const idOf = (id: string) => revisionIds.get(id) ?? randomUUID();
  return {
    ...entry,
    id: randomUUID(),
    revisions: entry.revisions.map((revision) => ({
      ...revision,
      id: idOf(revision.id),
      parentRevisionId: revision.parentRevisionId ? idOf(revision.parentRevisionId) : null,
      data: swap(revision.data),
    })),
    heads: entry.heads.map((head) => ({ ...head, revisionId: idOf(head.revisionId), data: swap(head.data) })),
  } satisfies EntryRecord;
};

/** The entry with a newer draft on top of its current one (a fast-forward for an import). */
const withNewerDraft = (
  entry: EntryRecord,
  swap: (data: Record<string, unknown>) => Record<string, unknown>,
) => {
  const draft = entry.heads.find((head) => head.state === 'draft') as EntryRecord['heads'][number];
  const revisionId = randomUUID();
  const data = swap(draft.data);
  return {
    ...entry,
    revisions: [
      ...entry.revisions,
      {
        id: revisionId,
        locale: draft.locale,
        parentRevisionId: draft.revisionId,
        reason: 'save' as const,
        data,
        createdAt: new Date().toISOString(),
      },
    ],
    heads: entry.heads.map((head) =>
      head === draft ? { ...head, revisionId, data, version: head.version + 1 } : head,
    ),
  } satisfies EntryRecord;
};

const swapValue = (from: unknown, to: unknown) => (data: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(data).map(([key, value]) => [key, value === from ? to : value]));

describe('importing links to shared entries that were never published', { timeout: 120_000 }, () => {
  let workdir: string;
  let instance: Instance | undefined;
  const ids = { author: '', ada: '', draftOnly: '', withAda: '' };
  let blogLines: BundleLine[];

  /** A bundle with the blog's export, its entries replaced by `entries`, and a matching `end` record. */
  const bundleOf = async (name: string, entries: readonly EntryRecord[]) => {
    const path = join(workdir, name);
    const end = blogLines.find((line) => line.type === 'end') as unknown as {
      counts: Record<string, number>;
    };
    await writeLines(path, [
      ...blogLines.filter((line) => line.type !== 'end' && line.type !== 'entry'),
      ...(entries as unknown as BundleLine[]),
      {
        type: 'end',
        counts: {
          ...end.counts,
          entry: entries.length,
          revision: entries.reduce((sum, entry) => sum + entry.revisions.length, 0),
        },
      },
    ]);
    return path;
  };

  beforeAll(async () => {
    workdir = await mkdtemp(join(tmpdir(), 'shapio-shared-transfer-links-'));
    instance = await startInstance();
    const shared = (definition: Record<string, unknown>) =>
      createDefinition((instance as Instance).admin, definition, 'models', 'network');
    ids.author = (
      await shared({
        kind: 'collection',
        apiKey: 'author',
        label: 'Author',
        fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
      })
    ).definition.id;
    await shared({
      kind: 'collection',
      apiKey: 'post',
      label: 'Post',
      fields: [
        { apiKey: 'title', label: 'Title', type: 'string' },
        {
          apiKey: 'author',
          label: 'Author',
          type: 'relation',
          settings: { target: ids.author, cardinality: 'one' },
        },
      ],
    });
    await setHome(instance, ids.author, PRIMARY_SITE_ID);
    ids.ada = await createPublished(instance, 'default', 'author', { name: 'Ada' });
    ids.draftOnly = expectStatus(
      await on(instance, 'default').post('/api/admin/content/author', {
        locale: 'en',
        data: { name: 'Draft' },
      }),
      201,
    ).json<EntryBody>().id;
    ids.withAda = await createPublished(instance, 'blog', 'post', { title: 'With Ada', author: ids.ada });
    blogLines = await exportSite(instance, 'blog', join(workdir, 'blog.ndjson'));
  });

  afterAll(async () => {
    await stopInstance(instance);
    await rm(workdir, { recursive: true, force: true });
  });

  const exportedPost = () => blogLines.find((line) => line.id === ids.withAda) as unknown as EntryRecord;

  it('reports a new link to an unpublished home entry exactly like a link to an unknown ID', async () => {
    const toDraft = renamed(exportedPost(), swapValue(ids.ada, ids.draftOnly));
    const unknownId = randomUUID();
    const toUnknown = renamed(exportedPost(), swapValue(ids.ada, unknownId));
    const result = await importSite(
      instance as Instance,
      'blog',
      await bundleOf('draft.ndjson', [toDraft, toUnknown]),
    );
    expect(result.code, result.stdout).toBe(1);
    const lineOf = (id: string) => result.stderr.split('\n').find((line) => line.includes(`! ${id}:`)) ?? '';
    expect(lineOf(toDraft.id)).toContain('RELATION_TARGET_MISSING');
    const masked = (id: string, target: string) => lineOf(id).replaceAll(id, 'X').replaceAll(target, 'T');
    expect(masked(toDraft.id, ids.draftOnly)).toBe(masked(toUnknown.id, unknownId));
    const rows = await (instance as Instance).database.db
      .selectFrom('entry_heads')
      .select('entry_id')
      .where('entry_id', 'in', [toDraft.id, toUnknown.id])
      .execute();
    expect(rows).toEqual([]);
  });

  it('imports a new link to a published home entry', async () => {
    const toAda = renamed(exportedPost(), (data) => data);
    const result = await importSite(instance as Instance, 'blog', await bundleOf('ada.ndjson', [toAda]));
    expect(result, `${result.stdout}\n${result.stderr}`).toMatchObject({ code: 0 });
    expect(
      expectStatus(
        await on(instance as Instance, 'blog').get(`/api/admin/content/post/${toAda.id}?locale=en`),
        200,
      ).json<EntryBody>().data.author,
    ).toBe(ids.ada);
  });

  it('keeps a stored link valid after its target was unpublished', async () => {
    const current = instance as Instance;
    expectStatus(
      await on(current, 'default').post(`/api/admin/content/author/${ids.ada}/unpublish`, {
        locales: ['en'],
      }),
      200,
    );
    const titleField = Object.entries(
      exportedPost().heads.find((head) => head.state === 'draft')?.data ?? {},
    ).find(([, value]) => value === 'With Ada')?.[0] as string;
    const updated = withNewerDraft(exportedPost(), (data) => ({ ...data, [titleField]: 'With Ada, edited' }));
    const result = await importSite(current, 'blog', await bundleOf('update.ndjson', [updated]));
    expect(result, `${result.stdout}\n${result.stderr}`).toMatchObject({ code: 0 });
    expect(
      expectStatus(
        await on(current, 'blog').get(`/api/admin/content/post/${ids.withAda}?locale=en`),
        200,
      ).json<EntryBody>().data,
    ).toMatchObject({ title: 'With Ada, edited', author: ids.ada });
  });
});
