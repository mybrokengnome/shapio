import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SHARED_ENTRIES_FAN_OUT_JOB } from '../src/constants/sharedEntries.js';
import { PRIMARY_SITE_ID, SITE_HEADER } from '../src/constants/sites.js';
import { createJobHandlers, createSharedEntriesJobHandlers } from '../src/jobs/handlers/index.js';
import { createWorker, type Worker } from '../src/jobs/worker.js';
import * as publicationsRepository from '../src/repositories/publications.js';
import * as sharedEntriesRepository from '../src/repositories/sharedEntries.js';
import { createSharedDefinition, expectStatus, type ModelBody } from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { silentLogger } from './helpers/silentLogger.js';
import { useTestDatabase } from './helpers/testDatabase.js';
import { waitFor } from './helpers/waitFor.js';

type HomeBody = { status: string; version: number; schemaVersion: number };

/**
 * A home change end to end (plan shared-content, D1 and D3): `PUT /api/admin/models/:id/home`, then the real
 * fan-out job on a worker. Every other workspace gets a new snapshot number linked to the home's, after a
 * set, a move, and a clear, and a workspace that is no longer any type's home loses its fan-out state once
 * its forced run is done.
 */
describe('setting a home: the fan-out it queues', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let network: SchemaClient;
  let author: ModelBody;
  let siteB: string;
  let siteC: string;
  const workers: Worker[] = [];
  const db = () => database.current.db;

  const setHome = async (homeSiteId: string | null) => {
    const current = expectStatus(
      await network.request({
        method: 'GET',
        url: `/api/admin/models/${author.definition.id}`,
        headers: { [SITE_HEADER]: 'default' },
      }),
      200,
    ).json<ModelBody>();
    return expectStatus(
      await network.request({
        method: 'PUT',
        url: `/api/admin/models/${author.definition.id}/home`,
        payload: { siteId: homeSiteId, version: current.version },
        headers: { [SITE_HEADER]: 'default' },
      }),
      200,
    ).json<HomeBody>();
  };

  const seqs = async (siteIds: readonly string[]) =>
    new Map(
      await Promise.all(
        siteIds.map(
          async (siteId) => [siteId, await publicationsRepository.currentSeq(siteId, db())] as const,
        ),
      ),
    );

  /** Runs the queued fan-out jobs on a worker until none is pending or running. */
  const runFanOut = async () => {
    const worker = createWorker({
      db: db(),
      handlers: createJobHandlers(createSharedEntriesJobHandlers({ db: db() })),
      workerId: `test-${randomUUID()}`,
      concurrency: 2,
      pollIntervalMs: 20,
      leaseMs: 10_000,
      log: silentLogger,
    });
    workers.push(worker);
    await waitFor(
      async () => {
        await worker.tick();
        await waitFor(async () => worker.runningJobIds.size === 0);
        const open = await db()
          .selectFrom('jobs')
          .select(['id'])
          .where('type', '=', SHARED_ENTRIES_FAN_OUT_JOB)
          .where('status', 'in', ['pending', 'running'])
          .execute();
        return open.length === 0;
      },
      { description: 'every fan-out job finished' },
    );
    const failed = await db()
      .selectFrom('jobs')
      .select(['last_error'])
      .where('type', '=', SHARED_ENTRIES_FAN_OUT_JOB)
      .where('status', '=', 'dead')
      .execute();
    expect(failed).toEqual([]);
  };

  /**
   * Each reader took a new number since `before`, and its latest link to `home` is a home number at least the
   * one the home had at the change. When two homes run at once (a move), each also numbers the other, so the
   * home's number can move past the one its run linked.
   */
  const expectLinked = async (home: string, readers: readonly string[], before: Map<string, number>) => {
    const homeSeq = await publicationsRepository.currentSeq(home, db());
    const after = await seqs(readers);
    for (const reader of readers) {
      expect(after.get(reader)).toBeGreaterThan(before.get(reader) ?? 0);
      const linked = await sharedEntriesRepository.findLatestHomeSeq(reader, home, db());
      expect(linked).toBeGreaterThanOrEqual(before.get(home) ?? 0);
      expect(linked).toBeLessThanOrEqual(homeSeq);
      const link = await db()
        .selectFrom('shared_content_links')
        .innerJoin('publication_snapshots as snapshot', (join) =>
          join
            .onRef('snapshot.site_id', '=', 'shared_content_links.site_id')
            .onRef('snapshot.seq', '=', 'shared_content_links.seq'),
        )
        .select(['snapshot.source'])
        .where('shared_content_links.site_id', '=', reader)
        .where('shared_content_links.home_site_id', '=', home)
        .orderBy('shared_content_links.seq', 'desc')
        .executeTakeFirstOrThrow();
      expect(link.source).toBe('shared');
    }
  };

  beforeAll(async () => {
    testApp = await createTestApp(database.current, { schemaListen: false });
    network = schemaClient(testApp.app, await createRoleToken(db()));
    const createSite = async (key: string) =>
      expectStatus(await network.post('/api/admin/sites', { key, name: `Workspace ${key}` }), 201).json<{
        id: string;
      }>().id;
    siteB = await createSite('b');
    siteC = await createSite('c');
    author = await createSharedDefinition(network, {
      kind: 'collection',
      apiKey: 'author',
      label: 'Author',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
    });
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.stop(500)));
  });

  afterAll(async () => {
    await testApp.app.close();
  });

  it('numbers every other workspace after a set, a move, and a clear, then drops the former home', async () => {
    // Set: the primary workspace becomes the home; B and C are numbered and linked to it.
    let before = await seqs([PRIMARY_SITE_ID, siteB, siteC]);
    await setHome(PRIMARY_SITE_ID);
    await runFanOut();
    await expectLinked(PRIMARY_SITE_ID, [siteB, siteC], before);
    // One home ran: the home took no number, and every reader links to its number exactly.
    expect((await seqs([PRIMARY_SITE_ID])).get(PRIMARY_SITE_ID)).toBe(before.get(PRIMARY_SITE_ID));
    for (const reader of [siteB, siteC]) {
      expect(await sharedEntriesRepository.findLatestHomeSeq(reader, PRIMARY_SITE_ID, db())).toBe(
        before.get(PRIMARY_SITE_ID),
      );
    }
    expect(await sharedEntriesRepository.findFanOutState(PRIMARY_SITE_ID, db())).toMatchObject({
      force: false,
    });

    // Move to B: B's forced run numbers the primary workspace and C; the primary workspace's forced run
    // numbers B and C once more, then its state goes (it is no type's home any longer).
    before = await seqs([PRIMARY_SITE_ID, siteB, siteC]);
    await setHome(siteB);
    await runFanOut();
    await expectLinked(siteB, [PRIMARY_SITE_ID, siteC], before);
    await expectLinked(PRIMARY_SITE_ID, [siteB, siteC], before);
    expect(await sharedEntriesRepository.findFanOutState(PRIMARY_SITE_ID, db())).toBeUndefined();
    expect(await sharedEntriesRepository.findFanOutState(siteB, db())).toMatchObject({ force: false });

    // Clear: B's forced run numbers the others once more, then its state goes too.
    before = await seqs([PRIMARY_SITE_ID, siteB, siteC]);
    await setHome(null);
    await runFanOut();
    await expectLinked(siteB, [PRIMARY_SITE_ID, siteC], before);
    expect(await sharedEntriesRepository.findFanOutState(siteB, db())).toBeUndefined();
    expect(await db().selectFrom('shared_fanout_state').select(['home_site_id']).execute()).toEqual([]);
  });
});
