import { randomUUID } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PUBLISHING_JOBS } from '../src/constants/publishing.js';
import { SHARED_ENTRIES_CHANGED_EVENT, SHARED_ENTRIES_FAN_OUT_JOB } from '../src/constants/sharedEntries.js';
import { PRIMARY_SITE_ID, SITE_HEADER } from '../src/constants/sites.js';
import { createContentPorts } from '../src/content/ports.js';
import { createUrlBuilder } from '../src/helpers/publicUrl.js';
import { createJobHandlers, createSharedEntriesJobHandlers } from '../src/jobs/handlers/index.js';
import { createWorker, type Worker } from '../src/jobs/worker.js';
import type { ModelAction } from '../src/permissions/types.js';
import { createPublishingJobEnvironment } from '../src/publishing/jobEnvironment.js';
import { createPublishingJobHandlers, PUBLISHING_OUTBOX_SUBSCRIBERS } from '../src/publishing/jobs.js';
import { createPublishingRuntime } from '../src/publishing/runtime.js';
import * as contentPurgeRepository from '../src/repositories/contentPurge.js';
import * as publicationsRepository from '../src/repositories/publications.js';
import * as sharedEntriesRepository from '../src/repositories/sharedEntries.js';
import * as sitesRepository from '../src/repositories/sites.js';
import { createSchemaJobHandlers } from '../src/schema/planner/changeJob.js';
import { SCHEMA_CHANGE_JOB, SCHEMA_FOLLOW_UP_JOB } from '../src/schema/planner/prerequisites.js';
import { queueForcedFanOut, runSharedEntriesFanOut } from '../src/services/sharedEntriesFanOut.js';
import {
  createRole,
  createSharedDefinition,
  createTokenForRole,
  expectStatus,
  runContentSchemaJobs,
  type EntryBody,
  type ModelBody,
} from './helpers/content.js';
import type { TestApp } from './helpers/createTestApp.js';
import { testDialect } from './helpers/env.js';
import {
  createPublishingTestApp,
  drainJobs,
  startReceiver,
  type FakeDns,
  type Receiver,
} from './helpers/publishing.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { silentLogger } from './helpers/silentLogger.js';
import { useTestDatabase } from './helpers/testDatabase.js';
import { waitFor } from './helpers/waitFor.js';

type ChangesBody = {
  from: number;
  to: number;
  items: Array<{ id: string; modelKey: string; routeKey: string; locales: Array<{ change: string }> }>;
};
type SnapshotBody = {
  seq: number;
  source: string;
  homes: Array<{ id: string; key: string | null; name: string | null; snapshot: number }>;
};
type ListBody = { data: Array<{ id: string; name: string }> };

/** Schema jobs run on the same worker: a worker without the fan-out handler would mark its jobs dead. */
const JOB_TYPES = [
  SHARED_ENTRIES_FAN_OUT_JOB,
  PUBLISHING_JOBS.webhookDeliver,
  PUBLISHING_JOBS.deploymentTrigger,
  SCHEMA_CHANGE_JOB,
  SCHEMA_FOLLOW_UP_JOB,
];

const namesOf = (response: LightMyRequestResponse) =>
  expectStatus(response, 200)
    .json<ListBody>()
    .data.map((entry) => entry.name)
    .sort();

/**
 * Shared entries, snapshots and events (plan shared-content, D3 and D4), through the real routes and the real
 * `sharedEntries.fanOut` job: a home's publishes of shared entries give every other workspace a snapshot
 * number linked to the home's, with a `shared_entries.changed` event for its webhooks and deployment
 * connections; pinned reads on a reader resolve at every number it ever had after a home appeared; the
 * changes API and restore on a reader list the home's entries (restore: as not restorable, under the caller's
 * read policy).
 *
 * Workspaces: `default` homes `author`; `reader` reads; `other` homes `note` (a second home for the
 * concurrency case) and reads `author`. `tag` is shared but has no home.
 */
describe('shared entries: snapshots, fan-out, events', () => {
  const database = useTestDatabase();
  let testApp: TestApp & { dns: FakeDns };
  let network: SchemaClient;
  let readerId: string;
  let otherId: string;
  let author: ModelBody;
  let note: ModelBody;
  let receiver: Receiver;
  let readerToken: string;
  let homeToken: string;
  /** The reader's number taken before any home existed. */
  let readerBeforeHomes: number;
  /** A workspace created after the homes (no home itself). */
  let lateId: string;
  const workers: Worker[] = [];
  const db = () => database.current.db;

  const on = (siteKey: string) => ({
    request: (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
      network.request({
        method,
        url,
        ...(payload === undefined ? {} : { payload: payload as object }),
        headers: { [SITE_HEADER]: siteKey },
      }),
  });
  const home = on('default');
  const reader = on('reader');
  const other = on('other');
  const delivery = (token: string, url: string) =>
    testApp.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

  const seqOf = (siteId: string) => publicationsRepository.currentSeq(siteId, db());
  const create = async (site: ReturnType<typeof on>, modelKey: string, data: object, publish = true) =>
    expectStatus(
      await site.request('POST', `/api/admin/content/${modelKey}`, { data, publish }),
      201,
    ).json<EntryBody>();
  const linksOf = async (siteId: string) =>
    (
      await db()
        .selectFrom('shared_content_links')
        .select(['seq', 'home_site_id', 'home_seq'])
        .where('site_id', '=', siteId)
        .orderBy('seq')
        .orderBy('home_site_id')
        .execute()
    ).map((row) => ({ seq: Number(row.seq), home: row.home_site_id, homeSeq: Number(row.home_seq) }));
  const fanOutJobs = () =>
    db().selectFrom('jobs').select(['id', 'status']).where('type', '=', SHARED_ENTRIES_FAN_OUT_JOB).execute();

  /** `PUT /api/admin/models/:id/home` (the network route, sent on the home). */
  const setHome = async (model: ModelBody, siteId: string | null) => {
    const current = expectStatus(
      await home.request('GET', `/api/admin/models/${model.definition.id}`),
      200,
    ).json<ModelBody>();
    expectStatus(
      await home.request('PUT', `/api/admin/models/${model.definition.id}/home`, {
        siteId,
        version: current.version,
      }),
      200,
    );
  };

  /** A worker with the fan-out, webhook and deployment handlers and the outbox subscribers. */
  const worker = () => {
    const runtime = createPublishingRuntime({
      db: db(),
      signingSecret: testApp.app.signingSecret,
      urls: createUrlBuilder(testApp.app.config.server),
      config: testApp.app.config.publishing,
      log: silentLogger,
      resolve: testApp.dns.resolver,
    });
    const created = createWorker({
      db: db(),
      handlers: createJobHandlers([
        ...createPublishingJobHandlers(createPublishingJobEnvironment(runtime)),
        ...createSharedEntriesJobHandlers({ db: db() }),
        ...createSchemaJobHandlers({ db: db(), ports: createContentPorts(db()) }),
      ]),
      subscribers: PUBLISHING_OUTBOX_SUBSCRIBERS,
      workerId: `test-${randomUUID()}`,
      concurrency: 4,
      pollIntervalMs: 20,
      leaseMs: 10_000,
      log: silentLogger,
    });
    workers.push(created);
    return created;
  };
  const drain = async () => {
    await drainJobs(worker(), db(), { types: JOB_TYPES });
    const dead = await db()
      .selectFrom('jobs')
      .select('last_error')
      .where('type', '=', SHARED_ENTRIES_FAN_OUT_JOB)
      .where('status', '=', 'dead')
      .execute();
    expect(dead.map((row) => row.last_error)).toEqual([]);
  };
  const deliveryToken = async (site: ReturnType<typeof on>, modelIds: string[]) => {
    const roleId = await createRole(
      db(),
      'delivery',
      modelIds.map((modelId) => ({ action: 'read' as const, modelId })),
    );
    return expectStatus(
      await site.request('POST', '/api/admin/tokens', { name: `token ${roleId}`, roleId }),
      201,
    ).json<{ token: string }>().token;
  };

  beforeAll(async () => {
    testApp = await createPublishingTestApp(database.current);
    network = schemaClient(testApp.app, await createRoleToken(db()));
    const createSite = async (key: string) =>
      expectStatus(await network.post('/api/admin/sites', { key, name: `Workspace ${key}` }), 201).json<{
        id: string;
      }>().id;
    readerId = await createSite('reader');
    otherId = await createSite('other');
    const shared = (apiKey: string) =>
      createSharedDefinition(network, {
        kind: 'collection',
        apiKey,
        label: apiKey,
        fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
      });
    author = await shared('author');
    note = await shared('note');
    const tag = await shared('tag');
    await runContentSchemaJobs(db());
    // Before any home: the reader's own number, which reads no shared entries.
    await create(reader, 'tag', { name: 'Before homes' });
    readerBeforeHomes = await seqOf(readerId);
    receiver = await startReceiver();
    await setHome(author, PRIMARY_SITE_ID);
    await setHome(note, otherId);
    await drain();
    readerToken = await deliveryToken(reader, [author.definition.id, note.definition.id, tag.definition.id]);
    homeToken = await deliveryToken(home, [author.definition.id, tag.definition.id]);
  });
  afterEach(async () => {
    await Promise.all(workers.splice(0).map((created) => created.stop(500)));
  });
  afterAll(async () => {
    await receiver.close();
    await testApp.app.close();
  });

  it('numbers every other workspace once when a home is set, and shows the home on the ledger', async () => {
    const links = await linksOf(readerId);
    expect(links.map((link) => link.home).sort()).toEqual([PRIMARY_SITE_ID, otherId].sort());
    const [authorLink] = links.filter((link) => link.home === PRIMARY_SITE_ID);
    const ledger = expectStatus(
      await reader.request('GET', `/api/admin/snapshots/${authorLink?.seq ?? 0}`),
      200,
    ).json<SnapshotBody>();
    expect(ledger.source).toBe('shared');
    expect(ledger.homes).toContainEqual({
      id: PRIMARY_SITE_ID,
      key: 'default',
      name: expect.any(String) as string,
      snapshot: authorLink?.homeSeq,
    });
    expect(await fanOutJobs()).not.toContainEqual(expect.objectContaining({ status: 'pending' }));
  });

  it('numbers every reader exactly once for a home publish, none for a type without a home', async () => {
    const before = { reader: await seqOf(readerId), other: await seqOf(otherId) };
    await create(home, 'author', { name: 'Ada' });
    await drain();
    const homeSeq = await seqOf(PRIMARY_SITE_ID);
    expect(await seqOf(readerId)).toBe(before.reader + 1);
    expect(await seqOf(otherId)).toBe(before.other + 1);
    expect((await linksOf(readerId)).at(-1)).toEqual({
      seq: before.reader + 1,
      home: PRIMARY_SITE_ID,
      homeSeq,
    });

    await create(home, 'tag', { name: 'News' });
    await create(reader, 'tag', { name: 'Local' });
    await drain();
    expect(await seqOf(readerId)).toBe(before.reader + 2);
    expect(await seqOf(otherId)).toBe(before.other + 1);
    // The reader's own publish queued no fan-out: it is no home.
    const keys = await db()
      .selectFrom('jobs')
      .select('idempotency_key')
      .where('type', '=', SHARED_ENTRIES_FAN_OUT_JOB)
      .execute();
    expect(keys.filter((row) => row.idempotency_key?.includes(readerId))).toEqual([]);
  });

  it('serves pinned reads on a reader through update, unpublish, delete, and a purge, as the home does', async () => {
    const pinned = (seq: number) => delivery(readerToken, `/api/content/authors?snapshot=${seq}`);
    /** The reader's pinned read equals the home's own at the home number it links. */
    const expectSameAsHome = async (seq: number) => {
      const homeSeq = (
        await sharedEntriesRepository.findHomeSeqsAt(readerId, seq, [PRIMARY_SITE_ID], db())
      ).get(PRIMARY_SITE_ID);
      const own = homeSeq
        ? namesOf(await delivery(homeToken, `/api/content/authors?snapshot=${homeSeq}`))
        : [];
      expect(namesOf(await pinned(seq))).toEqual(own);
      return own;
    };
    const grace = await create(home, 'author', { name: 'Grace' });
    await drain();
    const published = await seqOf(readerId);
    expect(namesOf(await pinned(published))).toContain('Grace');
    expectStatus(
      await home.request('PUT', `/api/admin/content/author/${grace.id}`, {
        expectedVersion: grace.version,
        data: { name: 'Grace v2' },
      }),
      200,
    );
    expectStatus(await home.request('POST', `/api/admin/content/author/${grace.id}/publish`, {}), 200);
    await drain();
    const updated = await seqOf(readerId);
    expect(namesOf(await pinned(updated))).toContain('Grace v2');
    expect(namesOf(await pinned(published))).toContain('Grace');
    expectStatus(await home.request('POST', `/api/admin/content/author/${grace.id}/unpublish`, {}), 200);
    await drain();
    const unpublished = await seqOf(readerId);
    expect(namesOf(await pinned(unpublished))).not.toContain('Grace v2');
    expect(namesOf(await pinned(updated))).toContain('Grace v2');
    const numbers = [readerBeforeHomes, published, updated, unpublished];
    for (const seq of numbers) {
      await expectSameAsHome(seq);
    }
    // A number taken before any home reads no shared entries.
    expect(namesOf(await pinned(readerBeforeHomes))).toEqual([]);

    // Deleting the entry takes it out of the home's own pinned reads at every number, and so out of the
    // reader's; purging it (as purging a deleted definition or workspace does) changes nothing more. At every
    // stage the reader reads exactly what the home reads at the number it links.
    expectStatus(await home.request('DELETE', `/api/admin/content/author/${grace.id}`), 204);
    await drain();
    numbers.push(await seqOf(readerId));
    for (const seq of numbers) {
      const names = await expectSameAsHome(seq);
      expect(names).not.toContain('Grace');
      expect(names).not.toContain('Grace v2');
    }
    await db()
      .transaction()
      .execute((trx) => contentPurgeRepository.purgeDeletedEntriesOfModels([author.definition.id], trx));
    for (const seq of numbers) {
      const names = await expectSameAsHome(seq);
      expect(names).not.toContain('Grace');
      expect(names).not.toContain('Grace v2');
    }
  });

  it('links a workspace created after the homes from its first number on', async () => {
    const created = expectStatus(
      await network.post('/api/admin/sites', { key: 'late', name: 'Late' }),
      201,
    ).json<{ id: string }>().id;
    lateId = created;
    const late = on('late');
    // Its first number links every home, before any job ran.
    expect((await linksOf(created)).map((link) => [link.seq, link.home]).sort()).toEqual(
      [
        [1, PRIMARY_SITE_ID],
        [1, otherId],
      ].sort(),
    );
    await create(late, 'tag', { name: 'Late tag' });
    const own = await seqOf(created);
    const token = await deliveryToken(late, [author.definition.id]);
    const current = namesOf(await delivery(token, '/api/content/authors'));
    expect(current.length).toBeGreaterThan(0);
    expect(namesOf(await delivery(token, `/api/content/authors?snapshot=${own}`))).toEqual(current);
    expect(namesOf(await delivery(token, '/api/content/authors?snapshot=1'))).toEqual(current);
    // Its forced fan-out finds it linked: no further number.
    await drain();
    expect(await seqOf(created)).toBe(own);
    expect(await runSharedEntriesFanOut(db(), PRIMARY_SITE_ID)).toMatchObject({ outcome: 'upToDate' });
  });

  it('never shows shared entries at number 0, and links the first number a workspace takes', async () => {
    // As `createSite` leaves a workspace that committed before a home's activation did: no number, no link.
    const raced = await db()
      .transaction()
      .execute(async (trx) => {
        const site = await sitesRepository.insert({ key: 'raced', name: 'Raced' }, trx);
        await sitesRepository.insertPublicationState(site.id, trx);
        return site.id;
      });
    expect(await seqOf(raced)).toBe(0);
    expect(await linksOf(raced)).toEqual([]);
    const token = await deliveryToken(on('raced'), [author.definition.id]);
    // Number 0 is no snapshot: a pinned read of it is refused.
    expect((await delivery(token, '/api/content/authors?snapshot=0')).statusCode).toBe(400);

    await create(on('raced'), 'tag', { name: 'First' });
    expect(await seqOf(raced)).toBe(1);
    expect((await linksOf(raced)).map((link) => [link.seq, link.home]).sort()).toEqual(
      [
        [1, PRIMARY_SITE_ID],
        [1, otherId],
      ].sort(),
    );
    const current = namesOf(await delivery(token, '/api/content/authors'));
    expect(current.length).toBeGreaterThan(0);
    expect(namesOf(await delivery(token, '/api/content/authors?snapshot=1'))).toEqual(current);
    await drain();
  });

  it('links a reader whose own publish comes before the forced fan-out of a new home', async () => {
    const fresh = await createSharedDefinition(network, {
      kind: 'collection',
      apiKey: 'speaker',
      label: 'Speaker',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
    });
    // `late2` has no link to `reader` as a home yet; `reader` becomes one, and before its forced run, `late2`
    // publishes: that number links `reader` at its committed number.
    const created = expectStatus(
      await network.post('/api/admin/sites', { key: 'late2', name: 'Late 2' }),
      201,
    ).json<{ id: string }>().id;
    await drain();
    await create(reader, 'speaker', { name: 'Hopper' });
    await setHome(fresh, readerId);
    await create(on('late2'), 'tag', { name: 'First' });
    const own = await seqOf(created);
    expect(await linksOf(created)).toContainEqual({
      seq: own,
      home: readerId,
      homeSeq: await seqOf(readerId),
    });
    const token = await deliveryToken(on('late2'), [fresh.definition.id]);
    expect(namesOf(await delivery(token, `/api/content/speakers?snapshot=${own}`))).toEqual(['Hopper']);
    await drain();
    await setHome(fresh, null);
    await drain();
  });

  it('maps a pin taken after a type is homed again to the home’s new period, before the fan-out runs', async () => {
    const badge = await createSharedDefinition(network, {
      kind: 'collection',
      apiKey: 'badge',
      label: 'Badge',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
    });
    const first = await create(home, 'badge', { name: 'v1' });
    await setHome(badge, PRIMARY_SITE_ID);
    await drain();
    const token = await deliveryToken(reader, [badge.definition.id]);
    const linked = await seqOf(readerId);
    expect(namesOf(await delivery(token, `/api/content/badges?snapshot=${linked}`))).toEqual(['v1']);

    // Cleared: the home's badges are its own again; it edits one and adds another.
    await setHome(badge, null);
    await drain();
    expectStatus(
      await home.request('PUT', `/api/admin/content/badge/${first.id}`, {
        expectedVersion: first.version,
        data: { name: 'v2' },
      }),
      200,
    );
    expectStatus(await home.request('POST', `/api/admin/content/badge/${first.id}/publish`, {}), 200);
    await create(home, 'badge', { name: 'only in cleared period' });

    // Homed again; the reader publishes its own entry before the forced fan-out runs.
    await setHome(badge, PRIMARY_SITE_ID);
    await create(reader, 'tag', { name: 'Before the fan-out' });
    const pinned = await seqOf(readerId);
    const live = namesOf(await delivery(token, '/api/content/badges'));
    expect(live).toEqual(['only in cleared period', 'v2']);
    expect(namesOf(await delivery(token, `/api/content/badges?snapshot=${pinned}`))).toEqual(live);
    // The earlier pin keeps the first period.
    expect(namesOf(await delivery(token, `/api/content/badges?snapshot=${linked}`))).toEqual(['v1']);

    await drain();
    expect(namesOf(await delivery(token, `/api/content/badges?snapshot=${pinned}`))).toEqual(live);
    await setHome(badge, null);
    await drain();
  });

  it('coalesces a burst of home publishes into a bounded number of jobs and links every reader to the end', async () => {
    const jobsBefore = (await fanOutJobs()).length;
    for (let index = 0; index < 50; index += 1) {
      await create(home, 'author', { name: `Burst ${index}` });
    }
    const queued = (await fanOutJobs()).length - jobsBefore;
    expect(queued).toBeLessThanOrEqual(2);
    await drain();
    const homeSeq = await seqOf(PRIMARY_SITE_ID);
    for (const siteId of [readerId, otherId]) {
      expect(await sharedEntriesRepository.findLatestHomeSeq(siteId, PRIMARY_SITE_ID, db())).toBe(homeSeq);
    }
    expect(await sharedEntriesRepository.findFanOutState(PRIMARY_SITE_ID, db())).toMatchObject({
      linkedSeq: homeSeq,
    });
  });

  it('takes no duplicate numbers under concurrent, retried, and stale runs', async () => {
    const readerBefore = await seqOf(readerId);
    await create(home, 'author', { name: 'Concurrent' });
    const homeSeq = await seqOf(PRIMARY_SITE_ID);
    const results = await Promise.all([
      runSharedEntriesFanOut(db(), PRIMARY_SITE_ID),
      runSharedEntriesFanOut(db(), PRIMARY_SITE_ID),
    ]);
    const linked = results.flatMap((result) => (result.outcome === 'linked' ? result.linked : []));
    expect(linked.filter((link) => link.siteId === readerId)).toHaveLength(1);
    expect(await runSharedEntriesFanOut(db(), PRIMARY_SITE_ID)).toEqual({ outcome: 'upToDate', homeSeq });
    // A run whose state was not moved (it crashed after linking) links nobody again.
    await db()
      .updateTable('shared_fanout_state')
      .set({ linked_seq: String(homeSeq - 1) })
      .where('home_site_id', '=', PRIMARY_SITE_ID)
      .execute();
    expect(await runSharedEntriesFanOut(db(), PRIMARY_SITE_ID)).toMatchObject({
      outcome: 'linked',
      linked: [],
    });
    await drain();
    expect(await seqOf(readerId)).toBe(readerBefore + 1);
  });

  it('consumes a forced run whatever other schema change happens meanwhile, and leaves no force behind', async () => {
    const unrelated = (apiKey: string) =>
      createSharedDefinition(network, {
        kind: 'collection',
        apiKey,
        label: apiKey,
        fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
      });
    // A schema change the readers' snapshots predate, then a force at it (as a home change does), then an
    // unrelated activation before the job runs.
    await unrelated('unrelatedOne');
    const before = { reader: await seqOf(readerId), other: await seqOf(otherId) };
    await db()
      .transaction()
      .execute((trx) => queueForcedFanOut(trx, PRIMARY_SITE_ID, new Date()));
    await unrelated('unrelatedTwo');
    await drain();
    expect(await seqOf(readerId)).toBe(before.reader + 1);
    expect(await seqOf(otherId)).toBe(before.other + 1);
    expect(await sharedEntriesRepository.findFanOutState(PRIMARY_SITE_ID, db())).toMatchObject({
      force: false,
    });
    expect((await fanOutJobs()).filter((job) => job.status === 'pending')).toEqual([]);
    // The home's next unrelated number renumbers nobody.
    await create(home, 'tag', { name: 'After the force' });
    await drain();
    expect(await seqOf(readerId)).toBe(before.reader + 1);
    // Forced again at the same schema version: the readers read through it already.
    await db()
      .transaction()
      .execute((trx) => queueForcedFanOut(trx, PRIMARY_SITE_ID, new Date()));
    await drain();
    expect(await seqOf(readerId)).toBe(before.reader + 1);
  });

  it('sends shared_entries.changed to the reader’s webhook and queues its publish connection', async () => {
    const webhook = expectStatus(
      await reader.request('POST', '/api/admin/webhooks', {
        name: 'Reader site',
        url: `${receiver.url}/hooks`,
        events: ['shared_entries.*'],
        allowPrivateNetwork: true,
      }),
      201,
    ).json<{ webhook: { id: string } }>();
    const connection = expectStatus(
      await reader.request('POST', '/api/admin/deployments/connections', {
        name: 'Reader build',
        provider: 'generic_webhook',
        settings: { url: `${receiver.url}/build` },
        secrets: {},
        triggerPolicy: ['publish'],
        debounceSeconds: 0,
        allowPrivateNetwork: true,
      }),
      201,
    ).json<{ connection: { id: string } }>().connection;

    await create(home, 'author', { name: 'Hedy' });
    const homeSeq = await seqOf(PRIMARY_SITE_ID);
    await drain();
    await waitFor(async () => receiver.requests.some((request) => request.path === '/hooks'));
    const events = receiver.requests.filter((request) => request.path === '/hooks');
    expect(events).toHaveLength(1);
    expect(events[0]?.headers['x-shapio-event']).toBe(SHARED_ENTRIES_CHANGED_EVENT);
    expect(JSON.parse(events[0]?.body ?? '{}')).toMatchObject({
      type: SHARED_ENTRIES_CHANGED_EVENT,
      data: {
        home: { id: PRIMARY_SITE_ID, key: 'default' },
        homeSnapshot: homeSeq,
        snapshot: await seqOf(readerId),
        models: [{ modelKey: 'author', routeKey: 'authors' }],
      },
    });
    const runs = await db()
      .selectFrom('deployment_runs')
      .select('trigger')
      .where('connection_id', '=', connection.id)
      .execute();
    expect(runs.map((run) => run.trigger)).toEqual(['publish']);
    await db().deleteFrom('webhooks').where('id', '=', webhook.webhook.id).execute();
    await db().deleteFrom('deployment_connections').where('id', '=', connection.id).execute();
  });

  it('lists the home’s entries in the reader’s changes, also from a number linked to no home', async () => {
    const from = await seqOf(readerId);
    const published = await create(home, 'author', { name: 'Katherine' });
    await drain();
    const to = await seqOf(readerId);
    const changes = expectStatus(
      await reader.request('GET', `/api/snapshots/changes?from=${from}&to=${to}`),
      200,
    ).json<ChangesBody>();
    expect(changes.items).toEqual([
      expect.objectContaining({ id: published.id, modelKey: 'author', routeKey: 'authors' }),
    ]);
    // From before any home: every author live at `to` is new to the reader.
    const authorsNow = expectStatus(
      await delivery(readerToken, `/api/content/authors?snapshot=${to}`),
      200,
    ).json<{ meta: { pagination: { total: number } } }>().meta.pagination.total;
    for (const start of [0, readerBeforeHomes]) {
      const all = expectStatus(
        await reader.request('GET', `/api/snapshots/changes?from=${start}&to=${to}&limit=500`),
        200,
      ).json<ChangesBody>();
      const authors = all.items.filter((item) => item.modelKey === 'author');
      expect(authors).toHaveLength(authorsNow);
      expect(authors.every((item) => item.locales.every((locale) => locale.change === 'published'))).toBe(
        true,
      );
    }
  });

  it('lists the home’s entries in a restore as not restorable, only to callers who may read them', async () => {
    const from = await seqOf(readerId);
    const published = await create(home, 'author', { name: 'Mary' });
    await create(reader, 'tag', { name: 'Restorable' });
    await drain();
    const restore = expectStatus(
      await reader.request('POST', `/api/admin/snapshots/${from}/restore`, {}),
      201,
    ).json<{ id: string }>();
    const review = expectStatus(
      await reader.request('GET', `/api/admin/change-sets/${restore.id}/review`),
      200,
    ).json<{ notRestorable: Array<{ entryId: string; reason: string; modelKey: string | null }> }>();
    expect(review.notRestorable).toEqual([
      expect.objectContaining({ entryId: published.id, reason: 'sharedEntry', modelKey: 'author' }),
    ]);

    // An admin who may restore but not read authors sees nothing of them.
    const tagModel = (
      await db().selectFrom('models').select('id').where('api_key', '=', 'tag').executeTakeFirstOrThrow()
    ).id;
    const roleId = await createRole(db(), 'admin', [
      { action: 'read', modelId: tagModel },
      { action: 'changes.manage' as ModelAction, modelId: null },
    ]);
    const limited = schemaClient(testApp.app, await createTokenForRole(db(), roleId));
    const limitedRestore = expectStatus(
      await limited.request({
        method: 'POST',
        url: `/api/admin/snapshots/${from}/restore`,
        payload: {},
        headers: { [SITE_HEADER]: 'reader' },
      }),
      201,
    ).json<{ id: string }>();
    const limitedReview = expectStatus(
      await reader.request('GET', `/api/admin/change-sets/${limitedRestore.id}/review`),
      200,
    ).json<{ notRestorable: Array<{ entryId: string }> }>();
    expect(limitedReview.notRestorable).toEqual([]);
  });

  it('finishes two homes publishing while a converting activation runs, with no deadlock or lost link', async () => {
    for (let round = 0; round < 5; round += 1) {
      const converting = await createSharedDefinition(network, {
        kind: 'collection',
        apiKey: `drafty${round}`,
        label: `Drafty ${round}`,
        fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
      });
      await drain();
      for (const site of [home, reader, other]) {
        await create(site, `drafty${round}`, { name: 'Draft' }, false);
      }
      const turnOff = async () => {
        const response = await network.put(`/api/admin/models/${converting.definition.id}`, {
          definition: { ...converting.definition, draftAndPublish: false },
          expectedVersion: converting.version,
          acknowledgeBreaking: true,
          acknowledgeDestructive: true,
        });
        expect(response.statusCode).toBe(202);
        await drain();
      };
      await Promise.all([
        create(home, 'author', { name: `Round ${round}` }),
        create(other, 'note', { name: `Round ${round}` }),
        create(home, 'author', { name: `Round ${round} again` }),
        turnOff(),
        drain(),
      ]);
    }
    await drain();
    for (const [homeId, modelId, readers] of [
      [PRIMARY_SITE_ID, author.definition.id, [readerId, otherId]],
      [otherId, note.definition.id, [readerId, PRIMARY_SITE_ID]],
    ] as const) {
      // Every reader reads the home at or after its last change to a shared entry.
      const lastChange = Math.max(
        ...(
          await db()
            .selectFrom('publication_log')
            .select(['from_seq', 'to_seq'])
            .where('site_id', '=', homeId)
            .where('model_id', '=', modelId)
            .execute()
        ).flatMap((row) => [Number(row.from_seq), Number(row.to_seq ?? 0)]),
      );
      expect(await sharedEntriesRepository.findFanOutState(homeId, db())).toMatchObject({
        linkedSeq: await seqOf(homeId),
      });
      for (const siteId of readers) {
        expect(await sharedEntriesRepository.findLatestHomeSeq(siteId, homeId, db())).toBeGreaterThanOrEqual(
          lastChange,
        );
        // Links only move forward: by number, home numbers never go down.
        const homeSeqs = (await linksOf(siteId))
          .filter((link) => link.home === homeId)
          .map((link) => link.homeSeq);
        expect(homeSeqs).toEqual([...homeSeqs].sort((a, b) => a - b));
      }
    }
  });

  it.skipIf(testDialect() === 'sqlite')(
    'lets publishers elsewhere and a new home’s fan-out state proceed side by side',
    async () => {
      // A transaction that holds a new home's state row (as a home activation does) blocks no publisher
      // in a workspace that is no home: they only read the fan-out state.
      const fresh = expectStatus(
        await network.post('/api/admin/sites', { key: 'gaps', name: 'Gaps' }),
        201,
      ).json<{ id: string }>().id;
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let insertedState = false;
      const holder = db()
        .transaction()
        .execute(async (trx) => {
          await sharedEntriesRepository.ensureFanOutState(fresh, trx);
          insertedState = true;
          await held;
          await trx.deleteFrom('shared_fanout_state').where('home_site_id', '=', fresh).execute();
        });
      await waitFor(async () => insertedState);
      const publishers = [reader, on('late')].flatMap((site) =>
        Array.from({ length: 5 }, (_, index) => create(site, 'tag', { name: `Gap ${index}` })),
      );
      await Promise.all(publishers);
      release();
      await holder;

      // And the reverse: open publishing transactions in non-home workspaces never hold up a new home's state.
      let releasePublishers: () => void = () => undefined;
      const publishersHeld = new Promise<void>((resolve) => {
        releasePublishers = resolve;
      });
      let open = 0;
      const holders = [readerId, lateId].map((siteId) =>
        db()
          .transaction()
          .execute(async (trx) => {
            await publicationsRepository.nextSeq(trx, siteId, { source: 'publish' });
            open += 1;
            await publishersHeld;
            throw new Error('rollback');
          })
          .catch(() => undefined),
      );
      await waitFor(async () => open === 2);
      await db()
        .transaction()
        .execute(async (trx) => {
          await sharedEntriesRepository.ensureFanOutState(fresh, trx);
          await trx.deleteFrom('shared_fanout_state').where('home_site_id', '=', fresh).execute();
        });
      releasePublishers();
      await Promise.all(holders);
    },
  );
});
