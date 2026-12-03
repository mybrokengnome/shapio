import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRIMARY_SITE_ID, SITE_HEADER } from '../src/constants/sites.js';
import { resolveModelById, type ContentModel } from '../src/content/model.js';
import { stageBundle, storeBundle } from '../src/content/transfer/bundleFile.js';
import { importedFamilyOf } from '../src/content/transfer/classify.js';
import { BUNDLE_FORMAT, BUNDLE_FORMAT_VERSION, type EntryRecord } from '../src/content/transfer/format.js';
import { importEntry } from '../src/content/transfer/importEntry.js';
import { runImportJob, type ImportProgress } from '../src/content/transfer/job.js';
import { runEntryWrite } from '../src/content/write/transaction.js';
import * as entriesRepository from '../src/repositories/entries.js';
import * as transferImportRepository from '../src/repositories/transferImport.js';
import { loadSnapshot } from '../src/schema/loadSnapshot.js';
import type { SchemaSnapshot } from '../src/schema/snapshot.js';
import { createDefinition, expectStatus, type ModelBody } from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { silentLogger } from './helpers/silentLogger.js';
import { useTestDatabase } from './helpers/testDatabase.js';

/**
 * A home is stored on a family's root only (plan shared-content D1), so a child kind of a homed root must be
 * held back through its root on every path that creates entries: the normal create path (the access guard, and
 * the write transaction's re-check of the model's ancestors under the write lock) and the transfer import (its
 * entry rows are inserted under the models' rows, checked against the root's home, and a refused row is the
 * `sharedEntryHome` conflict while the rest of the batch imports). Including a home set after the caller read
 * its schema.
 */
describe('entries of a child kind of a homed type, outside the home', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let token: string;
  let blogId: string;
  let root: ModelBody;
  let guest: ModelBody;
  let note: ModelBody;
  /** The blog's view read before the home was set (a caller that validated earlier). */
  let stale: SchemaSnapshot;
  let admin: SchemaClient;

  /** A new shared collection with no parent: a family of its own. */
  const createKid = async (apiKey: string) =>
    createDefinition(
      admin,
      {
        kind: 'collection',
        apiKey,
        label: apiKey,
        fields: [{ apiKey: 'text', label: 'Text', type: 'string' }],
      },
      'models',
      'network',
    );

  /** Moves a model under the homed `writer` family (a re-parent, live). */
  const reparent = async (kid: ModelBody) => {
    const current = expectStatus(
      await admin.get(`/api/admin/models/${kid.definition.id}`),
      200,
    ).json<ModelBody>();
    expectStatus(
      await admin.put(`/api/admin/models/${kid.definition.id}`, {
        definition: { ...current.definition, extends: root.definition.id },
        expectedVersion: current.version,
        acknowledgeBreaking: true,
      }),
      200,
    );
  };

  const rowsWith = async (ids: readonly string[]) =>
    database.current.db.selectFrom('entries').select(['id', 'site_id']).where('id', 'in', ids).execute();

  /** An import row of `modelId` as a caller holding `snapshot` names it (default: the schema now). */
  const importRow = async (modelId: string, snapshot?: SchemaSnapshot) => ({
    id: randomUUID(),
    modelId,
    ...importedFamilyOf(snapshot ?? (await loadSnapshot(database.current.db)).forSite(blogId), modelId),
    ownerAppUserId: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
  });

  beforeAll(async () => {
    testApp = await createTestApp(database.current, { schemaListen: false });
    token = await createRoleToken(database.current.db);
    admin = schemaClient(testApp.app, token);
    blogId = expectStatus(await admin.post('/api/admin/sites', { key: 'blog', name: 'Blog' }), 201).json<{
      id: string;
    }>().id;
    const shared = (definition: Record<string, unknown>) =>
      createDefinition(admin, definition, 'models', 'network');
    root = await shared({
      kind: 'collection',
      apiKey: 'writer',
      pluralApiKey: 'writers',
      label: 'Writer',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
    });
    guest = await shared({
      kind: 'collection',
      apiKey: 'guestWriter',
      pluralApiKey: 'guests',
      label: 'Guest writer',
      extends: root.definition.id,
      fields: [{ apiKey: 'blog', label: 'Blog', type: 'string' }],
    });
    note = await shared({
      kind: 'collection',
      apiKey: 'note',
      label: 'Note',
      fields: [{ apiKey: 'text', label: 'Text', type: 'string' }],
    });
    stale = (await loadSnapshot(database.current.db)).forSite(blogId);
    const current = expectStatus(
      await admin.get(`/api/admin/models/${root.definition.id}`),
      200,
    ).json<ModelBody>();
    expectStatus(
      await admin.put(`/api/admin/models/${root.definition.id}/home`, {
        siteId: PRIMARY_SITE_ID,
        version: current.version,
      }),
      200,
    );
  });

  afterAll(async () => {
    await testApp?.app.close();
  });

  it('refuses a create through the API before any lookup', async () => {
    const created = await testApp.app.inject({
      method: 'POST',
      url: '/api/admin/content/guestWriter',
      headers: { authorization: `Bearer ${token}`, [SITE_HEADER]: 'blog' },
      payload: { locale: 'en', data: { name: 'Grace' } },
    });
    expect(created.statusCode).toBe(403);
    expect(created.json()).toMatchObject({ error: { code: 'SHARED_ENTRY_HOME_ONLY' } });
    expect(
      await database.current.db
        .selectFrom('entries')
        .select('id')
        .where('model_id', '=', guest.definition.id)
        .execute(),
    ).toEqual([]);
  });

  it("refuses an insert in the write transaction when the home was set after the caller's read", async () => {
    const model = resolveModelById(stale, guest.definition.id) as ContentModel;
    const id = randomUUID();
    await expect(
      runEntryWrite(database.current.db, model, blogId, ['en'], (trx) =>
        entriesRepository.insert(
          {
            id,
            siteId: blogId,
            modelId: guest.definition.id,
            rootModelId: root.definition.id,
            ownerAppUserId: null,
            createdByAdminId: null,
          },
          trx,
        ),
      ),
    ).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' });
    expect(await rowsWith([id])).toEqual([]);
  });

  it('refuses a direct insert of a kind row outside the home through its root, and allows it in the home', async () => {
    const outside = { siteId: blogId, modelId: guest.definition.id, rootModelId: root.definition.id };
    const id = randomUUID();
    // No access guard and no write lock: the insert's own check on the root's stored home refuses it.
    await expect(
      entriesRepository.insert(
        { id, ...outside, ownerAppUserId: null, createdByAdminId: null },
        database.current.db,
      ),
    ).rejects.toThrow();
    expect(await rowsWith([id])).toEqual([]);
    const inHome = randomUUID();
    await entriesRepository.insert(
      { id: inHome, ...outside, siteId: PRIMARY_SITE_ID, ownerAppUserId: null, createdByAdminId: null },
      database.current.db,
    );
    expect(await rowsWith([inHome])).toEqual([{ id: inHome, site_id: PRIMARY_SITE_ID }]);
  });

  it('refuses import rows of the kind and its root through the root, and inserts the rest of the batch', async () => {
    const ofGuest = await importRow(guest.definition.id);
    const ofRoot = await importRow(root.definition.id);
    const ofNote = await importRow(note.definition.id);
    const refused = await transferImportRepository.insertEntries(
      blogId,
      [ofGuest, ofRoot, ofNote],
      database.current.db,
    );
    expect([...refused.homedElsewhere].sort()).toEqual([ofGuest.id, ofRoot.id].sort());
    expect([...refused.outOfScope]).toEqual([]);
    expect(await rowsWith([ofGuest.id, ofRoot.id, ofNote.id])).toEqual([{ id: ofNote.id, site_id: blogId }]);

    // In the home the same rows are inserted.
    const inHome = await importRow(guest.definition.id);
    const homeRefused = await transferImportRepository.insertEntries(
      PRIMARY_SITE_ID,
      [inHome],
      database.current.db,
    );
    expect(homeRefused.homedElsewhere.size).toBe(0);
    expect(await rowsWith([inHome.id])).toEqual([{ id: inHome.id, site_id: PRIMARY_SITE_ID }]);
  });

  it('refuses an imported entry of the kind, also with a schema read before the home was set', async () => {
    const id = randomUUID();
    const revisionId = randomUUID();
    const entry: EntryRecord = {
      type: 'entry',
      id,
      modelId: guest.definition.id,
      ownerAppUserId: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      revisions: [
        {
          id: revisionId,
          locale: 'en',
          parentRevisionId: null,
          reason: 'save',
          data: {},
          createdAt: '2026-11-01T00:00:00.000Z',
        },
      ],
      heads: [
        {
          locale: 'en',
          state: 'draft',
          revisionId,
          data: {},
          autosavedAt: null,
          version: 1,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          publishedAt: null,
        },
      ],
    };
    const context = {
      db: database.current.db,
      actor: { kind: 'system', component: 'test' } as const,
      siteId: blogId,
    };
    // A stale schema: the write path's re-check answers first (the job then reloads the schema and retries).
    await expect(importEntry(context, stale, entry)).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' });
    const fresh = (await loadSnapshot(database.current.db)).forSite(blogId);
    await expect(importEntry(context, fresh, entry)).rejects.toMatchObject({
      code: 'TRANSFER_ENTRY_CONFLICT',
      details: { reason: 'sharedEntryHome' },
    });
    expect(await rowsWith([id])).toEqual([]);
  });

  it('refuses an import row named under a family read before a re-parent into a homed family', async () => {
    const kid = await createKid('kid');
    const before = (await loadSnapshot(database.current.db)).forSite(blogId);
    await reparent(kid);
    const row = await importRow(kid.definition.id, before);
    // The stale snapshot names the kid as its own root, which has no home.
    expect(row.rootModelId).toBe(kid.definition.id);
    const refused = await transferImportRepository.insertEntries(blogId, [row], database.current.db);
    expect([...refused.moved]).toEqual([row.id]);
    expect(await rowsWith([row.id])).toEqual([]);
    // Named under the schema now, it is the homed family's, refused as such.
    const fresh = await importRow(kid.definition.id);
    expect([
      ...(await transferImportRepository.insertEntries(blogId, [fresh], database.current.db)).homedElsewhere,
    ]).toEqual([fresh.id]);
  });

  it('leaves no row in the workspace when a type moves into a homed family while the import runs', async () => {
    const kid = await createKid('lateKid');
    const at = '2026-11-01T00:00:00.000Z';
    const entryOf = (modelId: string): EntryRecord => {
      const revisionId = randomUUID();
      return {
        type: 'entry',
        id: randomUUID(),
        modelId,
        ownerAppUserId: null,
        createdAt: at,
        updatedAt: at,
        revisions: [
          { id: revisionId, locale: 'en', parentRevisionId: null, reason: 'save', data: {}, createdAt: at },
        ],
        heads: [
          {
            locale: 'en',
            state: 'draft',
            revisionId,
            data: {},
            autosavedAt: null,
            version: 1,
            createdAt: at,
            updatedAt: at,
            publishedAt: null,
          },
        ],
      };
    };
    // More than one batch of entry rows (100): the kid's row comes in the second, after the re-parent.
    const notes = Array.from({ length: 100 }, () => entryOf(note.definition.id));
    const late = entryOf(kid.definition.id);
    const records = [
      {
        type: 'header',
        format: BUNDLE_FORMAT,
        formatVersion: BUNDLE_FORMAT_VERSION,
        shapioVersion: '0.0.0',
        exportedAt: at,
        schemaVersion: 0,
        snapshot: 0,
        options: { headsOnly: false, includeUsers: false },
      },
      ...notes,
      late,
      { type: 'end', counts: { entry: 101, revision: 101 } },
    ];
    const staged = await stageBundle(
      Readable.from([`${records.map((record) => JSON.stringify(record)).join('\n')}\n`]),
    );
    const importId = randomUUID();
    const bundle = await storeBundle(testApp.app.mediaStorage, staged, importId);
    await staged.remove();
    let moved = false;
    const progress: ImportProgress = {
      phase: 'entries',
      line: 0,
      counts: {
        users: { added: 0, unchanged: 0 },
        media: { added: 0, unchanged: 0 },
        entries: { added: 0, updated: 0, unchanged: 0 },
        pruned: 0,
      },
      errors: [],
      errorCount: 0,
    };
    const result = (await runImportJob(
      { db: database.current.db, storage: testApp.app.mediaStorage },
      {
        id: randomUUID(),
        type: 'transfer.import',
        payload: { importId, siteId: blogId, bundle, prune: false, pendingChangeIds: [] },
        attempt: 1,
        maxAttempts: 1,
        idempotencyKey: null,
        checkpoint: progress,
        saveCheckpoint: async (checkpoint) => {
          const saved = checkpoint as ImportProgress;
          if (!moved && saved.phase === 'entries' && saved.line > 0) {
            moved = true;
            await reparent(kid);
          }
          return true;
        },
        signal: new AbortController().signal,
        log: silentLogger,
      },
    )) as ImportProgress;
    expect(moved).toBe(true);
    expect(await rowsWith([late.id])).toEqual([]);
    expect(result.counts.entries.added).toBe(100);
    expect(result.errors).toEqual([
      expect.objectContaining({ id: late.id, code: 'TRANSFER_ENTRY_CONFLICT' }),
    ]);
    expect(result.errors[0]?.message).toContain('sharedEntryHome');
  });
});
