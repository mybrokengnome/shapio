import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { CliIo } from '@shapio/cli';
import { REMOTE_COMMANDS } from '@shapio/cli';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SITE_HEADER } from '../src/constants/sites.js';
import type { AppUserRecord, EntryRecord, MediaAssetRecord } from '../src/content/transfer/format.js';
import { importEntry } from '../src/content/transfer/importEntry.js';
import { importMediaBatch } from '../src/content/transfer/importMedia.js';
import { importUserBatch } from '../src/content/transfer/importUsers.js';
import { AppError } from '../src/helpers/appError.js';
import * as transferImportRepository from '../src/repositories/transferImport.js';
import { loadSnapshot } from '../src/schema/loadSnapshot.js';
import { signUp } from './helpers/appUsers.js';
import { createSharedDefinition, expectStatus, type EntryBody } from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { createPng, runMediaJobs, uploadAsset } from './helpers/media.js';
import { createRoleToken, schemaClient } from './helpers/schemaAdmin.js';
import { createTestDatabase, type TestDatabase } from './helpers/testDatabase.js';

/**
 * Transfer import is scoped to its target workspace (plan promotion §8, WP4): a bundle entry whose ID
 * belongs to another workspace's entry (possible with a shared model) is an `otherWorkspace` conflict, and a
 * revision ID held by another entry is a `revisionCollision`. A media asset or app user ID another workspace
 * holds is an `otherWorkspace` conflict too. None of them is ever written.
 */

type BundleLine = { type: string } & Record<string, unknown>;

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

/** Replaces every string value equal to `from` in an entry's stored data. */
const swapText = (data: Record<string, unknown>, from: string, to: string) =>
  Object.fromEntries(Object.entries(data).map(([key, value]) => [key, value === from ? to : value]));

describe('transfer import into one workspace never touches another workspace’s data', () => {
  let database: TestDatabase | undefined;
  let testApp: TestApp | undefined;
  let workdir: string;
  let url: string;
  let adminToken: string;
  let blogId: string;
  /** The default workspace's entry of the shared model, as exported. */
  let exported: EntryRecord;
  let otherLines: BundleLine[];
  let mediaPath: string;
  /** The default workspace exported with its app user and media asset (`--include-users`). */
  let fullBundle: string;
  let fullLines: BundleLine[];

  /** Everything the database holds for these entries: heads and revisions. */
  const stateOf = async (entryIds: readonly string[]) => {
    const db = (database as TestDatabase).db;
    return {
      heads: await db
        .selectFrom('entry_heads')
        .select(['entry_id', 'site_id', 'locale', 'state', 'revision_id', 'version', 'data'])
        .where('entry_id', 'in', entryIds)
        .orderBy('entry_id')
        .orderBy('locale')
        .orderBy('state')
        .execute(),
      revisions: await db
        .selectFrom('content_revisions')
        .select(['id', 'entry_id', 'data'])
        .where('entry_id', 'in', entryIds)
        .orderBy('id')
        .execute(),
    };
  };

  /** A bundle with the exported lines but `entry` in place of the exported entry. */
  const bundleWith = async (name: string, entry: EntryRecord) => {
    const path = join(workdir, name);
    await writeLines(
      path,
      otherLines.map((line) => (line.type === 'entry' ? (entry as unknown as BundleLine) : line)),
    );
    return path;
  };

  const importInto = (site: string, path: string, dryRun: boolean) =>
    runCli('import', [
      '--url',
      url,
      '--token',
      adminToken,
      '--site',
      site,
      ...(dryRun ? ['--dry-run'] : []),
      path,
    ]);

  beforeAll(async () => {
    workdir = await mkdtemp(join(tmpdir(), 'shapio-transfer-workspaces-'));
    mediaPath = await mkdtemp(join(tmpdir(), 'shapio-transfer-workspaces-media-'));
    database = await createTestDatabase();
    testApp = await createTestApp(database, { schemaListen: false, env: { MEDIA_PATH: mediaPath } });
    await testApp.app.listen({ host: '127.0.0.1', port: 0 });
    url = `http://127.0.0.1:${(testApp.app.server.address() as AddressInfo).port}`;
    adminToken = await createRoleToken(database.db);
    const headers = { authorization: `Bearer ${adminToken}` };
    blogId = expectStatus(
      await testApp.app.inject({
        method: 'POST',
        url: '/api/admin/sites',
        headers,
        payload: { key: 'blog', name: 'Blog' },
      }),
      201,
    ).json<{ id: string }>().id;
    await createSharedDefinition(schemaClient(testApp.app, adminToken), {
      kind: 'collection',
      apiKey: 'label',
      label: 'Label',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
    });
    expectStatus(
      await testApp.app.inject({
        method: 'POST',
        url: '/api/admin/content/label',
        headers: { ...headers, [SITE_HEADER]: 'default' },
        payload: { data: { name: 'From default' }, publish: true },
      }),
      201,
    ).json<EntryBody>();
    const bundle = join(workdir, 'default.ndjson');
    const result = await runCli('export', ['--url', url, '--token', adminToken, '--site', 'default', bundle]);
    expect(result, result.stderr).toMatchObject({ code: 0 });
    otherLines = await readLines(bundle);
    exported = otherLines.find((line) => line.type === 'entry') as unknown as EntryRecord;

    // An app user and a media asset of the default workspace, then a bundle that carries them.
    await signUp(testApp.app, { email: `default-${randomUUID()}@example.com` });
    await uploadAsset(testApp.app, headers, {
      file: await createPng(64, 64),
      filename: 'default.png',
      mimeType: 'image/png',
    });
    await runMediaJobs(testApp.app, database.db);
    const admin = schemaClient(testApp.app, adminToken);
    expectStatus(await admin.post('/api/admin/media/folders', { name: 'Default folder' }), 201);
    expectStatus(
      await admin.post('/api/admin/webhooks', {
        name: 'Default hook',
        url: 'https://hooks.example.com/default',
        events: ['entry.published'],
      }),
      201,
    );
    expectStatus(
      await admin.post('/api/admin/deployments/connections', {
        name: 'Default site',
        provider: 'generic_webhook',
        settings: { url: 'https://build.example.com/default' },
        secrets: {},
        triggerPolicy: ['publish'],
        debounceSeconds: 0,
      }),
      201,
    );
    fullBundle = join(workdir, 'default-full.ndjson');
    const full = await runCli('export', [
      '--url',
      url,
      '--token',
      adminToken,
      '--site',
      'default',
      '--include-users',
      fullBundle,
    ]);
    expect(full, full.stderr).toMatchObject({ code: 0 });
    fullLines = await readLines(fullBundle);
  });

  afterAll(async () => {
    await testApp?.app.close();
    await database?.drop();
    await rm(workdir, { recursive: true, force: true });
    await rm(mediaPath, { recursive: true, force: true });
  });

  /** The default workspace's entry with a newer draft on top: a fast-forward if the IDs were this workspace's. */
  const fastForward = (): EntryRecord => {
    const draft = exported.heads.find((head) => head.state === 'draft');
    if (!draft) {
      throw new Error('The exported entry has no draft');
    }
    const revisionId = randomUUID();
    const data = swapText(draft.data, 'From default', 'Written from the blog');
    return {
      ...exported,
      revisions: [
        ...exported.revisions,
        {
          id: revisionId,
          locale: draft.locale,
          parentRevisionId: draft.revisionId,
          reason: 'save',
          data,
          createdAt: new Date().toISOString(),
        },
      ],
      heads: exported.heads.map((head) =>
        head === draft ? { ...head, revisionId, data, version: head.version + 1 } : head,
      ),
    };
  };

  it('reports another workspace’s entry ID as an otherWorkspace conflict and writes nothing', async () => {
    const before = await stateOf([exported.id]);
    expect(before.heads.length).toBeGreaterThan(0);
    const path = await bundleWith('ff.ndjson', fastForward());

    const planned = await importInto('blog', path, true);
    expect(planned.code, planned.stdout).toBe(1);
    expect(planned.stdout).toContain(
      `! entry ${exported.id} (label): otherWorkspace: this ID is in use in another workspace`,
    );
    // Nothing about the other workspace's entry beyond its ID being taken.
    expect(planned.stdout).not.toContain('From default');

    const refused = await importInto('blog', path, false);
    expect(refused.code, refused.stdout).toBe(1);
    expect(await stateOf([exported.id])).toEqual(before);

    // The job's own re-check, for a bundle that got past the plan (ADR 0011: never write another workspace).
    const snapshot = (await loadSnapshot((database as TestDatabase).db)).forSite(blogId);
    const context = {
      db: (database as TestDatabase).db,
      actor: { kind: 'system', component: 'transfer' } as const,
      siteId: blogId,
    };
    const error = await importEntry(context, snapshot, fastForward()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({
      code: 'TRANSFER_ENTRY_CONFLICT',
      details: { entryId: exported.id, reason: 'otherWorkspace' },
    });
    expect(await stateOf([exported.id])).toEqual(before);
  });

  it('still fast-forwards the same entry in its own workspace', async () => {
    const path = await bundleWith('own.ndjson', fastForward());
    const planned = await importInto('default', path, true);
    expect(planned, planned.stderr).toMatchObject({ code: 0 });
    expect(planned.stdout).toContain('Entries: 0 added, 1 updated, 0 unchanged, 0 conflicting');
  });

  it('reports a revision ID held by another entry as a revisionCollision and writes nothing', async () => {
    const before = await stateOf([exported.id]);
    const draft = exported.heads.find((head) => head.state === 'draft');
    const taken = exported.revisions.find((revision) => revision.id === draft?.revisionId);
    if (!draft || !taken) {
      throw new Error('The exported draft has no revision');
    }
    const intruderId = randomUUID();
    const data = swapText(draft.data, 'From default', 'Intruder');
    const intruder: EntryRecord = {
      ...exported,
      id: intruderId,
      revisions: [{ ...taken, data }],
      heads: [{ ...draft, data, version: 1 }],
    };
    const path = await bundleWith('collision.ndjson', intruder);

    for (const site of ['blog', 'default']) {
      const planned = await importInto(site, path, true);
      expect(planned.code, planned.stdout).toBe(1);
      expect(planned.stdout).toContain(
        `! entry ${intruderId} (label): revisionCollision: revision ${taken.id} is in use by another entry`,
      );
    }
    const refused = await importInto('blog', path, false);
    expect(refused.code, refused.stdout).toBe(1);

    const snapshot = (await loadSnapshot((database as TestDatabase).db)).forSite(blogId);
    const context = {
      db: (database as TestDatabase).db,
      actor: { kind: 'system', component: 'transfer' } as const,
      siteId: blogId,
    };
    await expect(importEntry(context, snapshot, intruder)).rejects.toMatchObject({
      code: 'TRANSFER_ENTRY_CONFLICT',
      details: { entryId: intruderId, reason: 'revisionCollision' },
    });
    expect(await stateOf([exported.id, intruderId])).toEqual(before);
    const intruderRow = await (database as TestDatabase).db
      .selectFrom('entries')
      .select('id')
      .where('id', '=', intruderId)
      .executeTakeFirst();
    // The transaction that would have created the bare entry row rolled back with the conflict.
    expect(intruderRow).toBeUndefined();
  });

  it('reports another workspace’s app user and media asset IDs as otherWorkspace conflicts and writes nothing', async () => {
    const db = (database as TestDatabase).db;
    const user = fullLines.find((line) => line.type === 'appUser') as unknown as AppUserRecord;
    const asset = fullLines.find((line) => line.type === 'mediaAsset') as unknown as MediaAssetRecord;
    expect(user).toBeDefined();
    expect(asset).toBeDefined();
    const accountState = async () => ({
      user: await db.selectFrom('app_users').selectAll().where('id', '=', user.id).execute(),
      roles: await db
        .selectFrom('app_user_roles')
        .selectAll()
        .where('app_user_id', '=', user.id)
        .orderBy('role_id')
        .execute(),
      oauth: await db
        .selectFrom('app_oauth_accounts')
        .selectAll()
        .where('app_user_id', '=', user.id)
        .execute(),
      asset: await db.selectFrom('media_assets').selectAll().where('id', '=', asset.id).execute(),
    });
    const before = await accountState();
    expect(before.user).toHaveLength(1);
    expect(before.asset).toHaveLength(1);

    const planned = await importInto('blog', fullBundle, true);
    expect(planned.code, planned.stdout).toBe(1);
    expect(planned.stdout).toContain(
      `! user ${user.id}: otherWorkspace: this ID is in use in another workspace`,
    );
    expect(planned.stdout).toContain(
      `! asset ${asset.id}: otherWorkspace: this ID is in use in another workspace`,
    );
    // Nothing about the other workspace's records beyond their IDs being taken.
    expect(planned.stdout).not.toContain(user.email);
    expect(planned.stdout).not.toContain(asset.filename);
    const refused = await importInto('blog', fullBundle, false);
    expect(refused.code, refused.stdout).toBe(1);
    expect(await accountState()).toEqual(before);

    // The job's own checks, for a bundle that got past the plan.
    const users = await importUserBatch(db, blogId, [{ ...user, roleKeys: [] }]);
    expect(users).toEqual({
      added: 0,
      unchanged: 0,
      errors: [{ id: user.id, code: 'OTHER_WORKSPACE', message: 'this ID is in use in another workspace' }],
    });
    const media = await importMediaBatch(db, (testApp as TestApp).app.mediaStorage, blogId, [asset]);
    expect(media).toEqual({
      added: 0,
      unchanged: 0,
      errors: [{ id: asset.id, code: 'OTHER_WORKSPACE', message: 'this ID is in use in another workspace' }],
    });
    // Another workspace's account never owns an entry the import writes here.
    expect((await transferImportRepository.findAppUsers(blogId, [user.id], [])).ids.has(user.id)).toBe(false);
    expect(await accountState()).toEqual(before);

    // In its own workspace the same records are present and unchanged.
    const own = await importInto('default', fullBundle, true);
    expect(own, own.stderr).toMatchObject({ code: 0 });
    expect(own.stdout).toContain('No conflicts.');
  });

  it('reports another workspace’s folder, webhook, and deployment connection IDs as otherWorkspace conflicts', async () => {
    const idOf = (type: string) =>
      (fullLines.find((line) => line.type === type) as unknown as { id: string }).id;
    const folderId = idOf('mediaFolder');
    const webhookId = idOf('webhook');
    const connectionId = idOf('deploymentConnection');
    const planned = await importInto('blog', fullBundle, true);
    expect(planned.code, planned.stdout).toBe(1);
    for (const line of [
      `! folder ${folderId}: otherWorkspace: this ID is in use in another workspace`,
      `! webhook ${webhookId}: otherWorkspace: this ID is in use in another workspace`,
      `! connection ${connectionId}: otherWorkspace: this ID is in use in another workspace`,
    ]) {
      expect(planned.stdout).toContain(line);
    }
    expect(planned.stdout).not.toContain('Default folder');
    expect(planned.stdout).not.toContain('Default hook');
    expect(planned.stdout).not.toContain('Default site');
    const own = await importInto('default', fullBundle, true);
    expect(own, own.stderr).toMatchObject({ code: 0 });
  });

  it('refuses a bundle that only points into another workspace’s folder, and never files an asset there', async () => {
    const db = (database as TestDatabase).db;
    const storage = (testApp as TestApp).app.mediaStorage;
    const foreignFolder = (fullLines.find((line) => line.type === 'mediaFolder') as unknown as { id: string })
      .id;
    const asset = fullLines.find((line) => line.type === 'mediaAsset') as unknown as MediaAssetRecord;
    // A new folder under the other workspace's folder, and a new asset filed in it.
    const file = await createPng(32, 32);
    const assetId = randomUUID();
    const pointing: MediaAssetRecord = {
      ...asset,
      id: assetId,
      storageKey: `${asset.visibility}/${assetId}/pointing.png`,
      sha256: createHash('sha256').update(file).digest('hex'),
      sizeBytes: file.length,
      folderId: foreignFolder,
    };
    const childFolder = {
      type: 'mediaFolder',
      id: randomUUID(),
      parentId: foreignFolder,
      name: 'Child',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const lines = otherLines.filter((line) => line.type !== 'entry');
    const end = lines.pop() as BundleLine;
    const path = join(workdir, 'pointing.ndjson');
    await writeLines(path, [...lines, childFolder, pointing, end]);
    const planned = await importInto('blog', path, true);
    expect(planned.code, planned.stdout).toBe(1);
    expect(planned.stdout).toContain(
      `! folder ${foreignFolder}: otherWorkspace: this ID is in use in another workspace`,
    );
    expect(planned.stdout).toContain('1 conflict(s)');
    expect(
      await db.selectFrom('media_folders').select('id').where('id', '=', childFolder.id).execute(),
    ).toEqual([]);

    // The job's own check: the asset is imported, but outside the other workspace's folder.
    await storage.active.put(pointing.storageKey, Readable.from([file]), {
      contentType: 'image/png',
      contentLength: file.length,
    });
    const media = await importMediaBatch(db, storage, blogId, [pointing]);
    expect(media).toEqual({ added: 1, unchanged: 0, errors: [] });
    expect(
      await db
        .selectFrom('media_assets')
        .select(['site_id', 'folder_id'])
        .where('id', '=', assetId)
        .execute(),
    ).toEqual([{ site_id: blogId, folder_id: null }]);
  });
});
