import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SHAPIO_VERSION } from '../src/constants/version.js';
import {
  createClient,
  startInstances,
  type InstanceClient,
  type TestInstance,
  type TestInstances,
} from './helpers/instances.js';
import { buildUploadForm, createPng, type MediaAssetBody, type UploadGrantBody } from './helpers/media.js';
import { waitFor } from './helpers/waitFor.js';

/**
 * Acceptance of pulling change sets (plan promotion §11) across three real instances, each on its own database
 * with its own item ID key and schema ID: dev → staging → production. Staging requires approval; production's
 * default locale is not dev's. Everything goes through routes and the instances' own workers: sets are made
 * and shipped on dev as a person would, pulled by the target, and shipped through the target's own flow.
 */
type Json = Record<string, unknown>;
type Answer = { status: number; body: unknown };
type ChangeSet = {
  id: string;
  status: string;
  version: number;
  error: unknown;
  shippedSnapshot?: number | null;
  promotedFrom: null | {
    origin: Hop;
    via: Hop[];
  };
  approval: { status: string; outdated: boolean };
};
type Hop = {
  environmentName: string | null;
  url: string;
  siteKey: string;
  changeSetId: string;
  title: string;
  reportedByUpstream?: boolean;
};
type Promotion = { id: string; status: string; changeSetId: string | null; error: unknown };
type PlanEntry = { entryId: string; action: string; status: string; reason: string | null };
type Plan = {
  ok: boolean;
  definitions: Array<{ id: string; action: string; reason: string | null; dependency: boolean }>;
  entries: PlanEntry[];
  media: { files: Array<{ assetId: string }> };
  permissions: { refused: Array<{ kind: string; id: string | null; action: string; message: string }> };
};
type Entry = { id: string; version: number; status: string; locale: string; data: Json };
type Model = { version: number; definition: { id: string; fields: Array<Json & { apiKey: string }> } & Json };
type Card = { id: string; heading: string };

const answerOf = <T>(answer: Answer, status: number, what: string): T => {
  if (answer.status !== status) {
    throw new Error(`${what}: expected ${status}, got ${answer.status} ${JSON.stringify(answer.body)}`);
  }
  return answer.body as T;
};

const errorCodeOf = (answer: Answer) => (answer.body as { error?: { code?: string } } | null)?.error?.code;

const getSet = async (client: InstanceClient, id: string) =>
  answerOf<ChangeSet>(await client.get(`/api/admin/change-sets/${id}`), 200, `get set ${id}`);

const shipRequest = async (client: InstanceClient, id: string) =>
  client.post(`/api/admin/change-sets/${id}/ship`, {
    expectedVersion: (await getSet(client, id)).version,
    acknowledgeBreaking: true,
    acknowledgeDestructive: true,
  });

/** The error lines the spawned servers logged, for failure messages. */
let serverErrors: () => string = () => '';

/** Ships a set and waits until the instance's own worker finished it. */
const ship = async (client: InstanceClient, id: string) => {
  const answer = await shipRequest(client, id);
  if (answer.status !== 200 && answer.status !== 202) {
    throw new Error(`ship ${id}: ${answer.status} ${JSON.stringify(answer.body)}${serverErrors()}`);
  }
  const done = await waitFor(
    async () => {
      const set = await getSet(client, id);
      return set.status === 'shipped' || set.status === 'failed' ? set : undefined;
    },
    { timeoutMs: 60_000, description: `set ${id} to ship` },
  );
  expect(done).toMatchObject({ status: 'shipped', error: null });
  return done;
};

const createSet = async (client: InstanceClient, title: string) =>
  answerOf<ChangeSet>(await client.post('/api/admin/change-sets', { title }), 201, `create set ${title}`).id;

const draftDefinition = async (
  client: InstanceClient,
  setId: string,
  category: 'model' | 'component',
  definition: Json & { id: string },
  baseVersion: number | null,
) =>
  answerOf(
    await client.put(`/api/admin/change-sets/${setId}/schema/${definition.id}`, {
      category,
      definition,
      baseVersion,
    }),
    200,
    `draft ${String(definition.apiKey)}`,
  );

const addItem = async (
  client: InstanceClient,
  setId: string,
  modelKey: string,
  entryId: string,
  action: 'publish' | 'unpublish' = 'publish',
  locale = 'en',
) =>
  answerOf(
    await client.post(`/api/admin/change-sets/${setId}/items`, { modelKey, entryId, locale, action }),
    200,
    `add ${action} of ${modelKey} ${entryId}`,
  );

const createEntry = async (client: InstanceClient, modelKey: string, data: Json, publish = false) =>
  answerOf<Entry>(
    await client.post(`/api/admin/content/${modelKey}`, { locale: 'en', data, publish }),
    201,
    `create ${modelKey}`,
  );

const getEntry = async (client: InstanceClient, modelKey: string, id: string, locale = 'en') =>
  answerOf<Entry>(
    await client.get(`/api/admin/content/${modelKey}/${id}?locale=${locale}`),
    200,
    `get ${modelKey} ${id}`,
  );

const editEntry = async (client: InstanceClient, modelKey: string, id: string, data: Json) => {
  const current = await getEntry(client, modelKey, id);
  return answerOf<Entry>(
    await client.put(`/api/admin/content/${modelKey}/${id}`, {
      locale: 'en',
      expectedVersion: current.version,
      data: { ...current.data, ...data },
    }),
    200,
    `edit ${modelKey} ${id}`,
  );
};

const getModel = async (client: InstanceClient, id: string) =>
  answerOf<Model>(await client.get(`/api/admin/models/${id}`), 200, `model ${id}`);

const currentSnapshot = async (client: InstanceClient) =>
  answerOf<{ snapshot: number }>(await client.get('/api/snapshots/current'), 200, 'current snapshot')
    .snapshot;

/** Uploads a PNG into a folder through the grant flow and waits until the instance processed it. */
const uploadImage = async (client: InstanceClient, folderId: string) => {
  const file = await createPng(24, 12);
  const grant = answerOf<UploadGrantBody>(
    await client.post('/api/admin/media/uploads', {
      filename: 'cover.png',
      mimeType: 'image/png',
      sizeBytes: file.length,
      folderId,
    }),
    201,
    'upload grant',
  );
  const upload = await fetch(grant.upload.url, {
    method: 'POST',
    body: buildUploadForm(grant, file, 'cover.png'),
  });
  await upload.body?.cancel();
  expect(upload.status).toBeLessThan(300);
  const asset = answerOf<MediaAssetBody>(
    await client.post(`/api/admin/media/uploads/${grant.grantId}/confirm`),
    201,
    'confirm upload',
  );
  await waitFor(
    async () =>
      (await client.get<{ status?: string }>(`/api/admin/media/assets/${asset.id}`)).body.status === 'ready',
    { timeoutMs: 30_000, description: 'the upload to be processed' },
  );
  return asset;
};

/** Starts a pull and waits until it ends. */
const pull = async (client: InstanceClient, environmentId: string, changeSetId: string) => {
  const started = answerOf<Promotion>(
    await client.post('/api/admin/promotions', { environmentId, changeSetId }),
    202,
    'pull',
  );
  return waitFor(
    async () => {
      const promotion = answerOf<Promotion>(
        await client.get(`/api/admin/promotions/${started.id}`),
        200,
        'get promotion',
      );
      return ['done', 'failed', 'refused', 'canceled'].includes(promotion.status) ? promotion : undefined;
    },
    { timeoutMs: 60_000, description: `pull ${started.id} to end` },
  );
};

const dryRun = async (client: InstanceClient, environmentId: string, changeSetId: string) =>
  answerOf<Plan>(
    await client.post(`/api/admin/environments/${environmentId}/dry-run`, { changeSetId }),
    200,
    'dry run',
  );

/** Pulls a set and expects it to arrive. */
const pullDone = async (client: InstanceClient, environmentId: string, changeSetId: string) => {
  const done = await pull(client, environmentId, changeSetId);
  expect(done).toMatchObject({ status: 'done', error: null });
  return done.changeSetId as string;
};

/** Timestamps differ per instance; everything else of a delivery answer must match. */
const TIMESTAMP_KEYS = new Set(['createdAt', 'updatedAt', 'publishedAt', 'firstPublishedAt']);

const withoutTimestamps = (value: unknown, origin: string): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => withoutTimestamps(item, origin));
  }
  if (typeof value === 'string') {
    // Media URLs name the serving instance, and the storage key each instance made for the file.
    return value
      .split(origin)
      .join('<origin>')
      .replace(/(\/api\/media\/f\/[a-z]+\/[0-9a-f-]{36}\/)[0-9a-f]+\//, '$1<key>/');
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !TIMESTAMP_KEYS.has(key))
        .map(([key, item]) => [key, withoutTimestamps(item, origin)]),
    );
  }
  return value;
};

/** A proxy in front of an instance that rewrites the version its capabilities report. */
const startVersionProxy = async (target: string, version: string) => {
  const server: Server = createServer((req, res) => {
    const forward = httpRequest(
      `${target}${req.url ?? '/'}`,
      { method: req.method, headers: { ...req.headers, host: new URL(target).host } },
      (upstream) => {
        if (!(req.url ?? '').includes('/promotion-export/capabilities')) {
          res.writeHead(upstream.statusCode ?? 502, upstream.headers);
          upstream.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        upstream.on('data', (chunk: Buffer) => chunks.push(chunk));
        upstream.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
          const rewritten = JSON.stringify({ ...body, shapioVersion: version });
          res.writeHead(upstream.statusCode ?? 502, { 'content-type': 'application/json' });
          res.end(rewritten);
        });
      },
    );
    req.pipe(forward);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

describe('pulling change sets along dev → staging → production', { timeout: 600_000 }, () => {
  let instances: TestInstances;
  let dev: TestInstance;
  let staging: TestInstance;
  let production: TestInstance;
  /** Staging pulls from dev, production from staging. */
  const environments = { stagingFromDev: '', productionFromStaging: '' };
  let reviewer: InstanceClient;
  const ids = {
    card: randomUUID(),
    article: randomUUID(),
    page: randomUUID(),
    settings: randomUUID(),
    tag: randomUUID(),
  };
  const entries = {} as Record<'kept' | 'removed' | 'fresh' | 'fresh2' | 'settings' | 'page', string>;
  const sets = { launch: '', stagingLaunch: '' };
  let imageId: string;
  let folderId: string;
  /** The page's two cards on dev: one written with an ID, one stored without (legacy). */
  const cards = { real: '', legacyOnDev: '' };

  const environment = async (on: TestInstance, from: TestInstance, name: string) =>
    answerOf<{ id: string }>(
      await on.client.post('/api/admin/environments', {
        name,
        url: from.url,
        upstreamSiteKey: from.workspaceKey,
        token: from.token,
        allowPrivateNetwork: true,
      }),
      201,
      `create environment ${name}`,
    ).id;

  /** Staging requires approval: ask for it as the owner, sign as the reviewer, ship as the owner. */
  const approve = async (setId: string) => {
    answerOf(
      await staging.client.post(`/api/admin/change-sets/${setId}/approval/request`, {}),
      200,
      'request',
    );
    answerOf(await reviewer.post(`/api/admin/change-sets/${setId}/approval/approve`, {}), 200, 'approve');
    expect((await getSet(staging.client, setId)).approval).toMatchObject({
      status: 'approved',
      outdated: false,
    });
  };

  /** Dev ships, staging pulls and ships under approval, production pulls from staging and ships. */
  const promote = async (devSetId: string) => {
    const atStaging = await pullDone(staging.client, environments.stagingFromDev, devSetId);
    await approve(atStaging);
    await ship(staging.client, atStaging);
    const atProduction = await pullDone(production.client, environments.productionFromStaging, atStaging);
    await ship(production.client, atProduction);
    return { atStaging, atProduction };
  };

  beforeAll(async () => {
    instances = await startInstances([{ name: 'dev' }, { name: 'staging' }, { name: 'production' }], {
      env: { OUTBOUND_PRIVATE_NETWORK_ALLOWLIST: '127.0.0.1/32' },
    });
    dev = instances.get('dev');
    staging = instances.get('staging');
    production = instances.get('production');
    serverErrors = () =>
      instances.all
        .flatMap((instance) =>
          instance.server.logs
            .filter((line) => (line.level ?? 0) >= 50)
            .map((line) => `\n${instance.name}: ${JSON.stringify(line)}`),
        )
        .join('');

    // Production writes German by default; English exists there too.
    answerOf(await production.client.post('/api/admin/locales', { code: 'de', label: 'German' }), 201, 'de');
    answerOf(
      await production.client.post('/api/admin/locales/de/default', { acknowledgeBreaking: true }),
      200,
      'make de the default',
    );

    environments.stagingFromDev = await environment(staging, dev, 'Dev');
    environments.productionFromStaging = await environment(production, staging, 'Staging');

    // Staging: one reviewer role must approve every set before it ships.
    const grant = (action: string) => ({ action, modelId: null, condition: null, fieldIds: null });
    const reviewerRole = answerOf<{ id: string }>(
      await staging.client.post('/api/admin/roles', {
        key: 'reviewer',
        name: 'Reviewer',
        kind: 'admin',
        permissions: ['read', 'changes.manage', 'changes.approve'].map(grant),
      }),
      201,
      'reviewer role',
    ).id;
    const reviewerToken = answerOf<{ token: string }>(
      await staging.client.post('/api/admin/tokens', { name: 'Reviewer', roleId: reviewerRole }),
      201,
      'reviewer token',
    ).token;
    reviewer = createClient(staging.url, reviewerToken);
    const approval = answerOf<{ version: number }>(
      await staging.client.get('/api/admin/site/change-sets'),
      200,
      'approval settings',
    );
    answerOf(
      await staging.client.put('/api/admin/site/change-sets', {
        expectedVersion: approval.version,
        mode: 'custom',
        workflow: { stages: [{ name: 'Review', roleIds: [reviewerRole], required: 1 }], selfApproval: false },
      }),
      200,
      'require approval on staging',
    );

    // The models every instance starts with, pulled like everything else.
    const models = await createSet(dev.client, 'Models');
    await draftDefinition(
      dev.client,
      models,
      'component',
      {
        id: ids.card,
        kind: 'component',
        apiKey: 'card',
        label: 'Card',
        fields: [{ apiKey: 'heading', label: 'Heading', type: 'string' }],
      },
      null,
    );
    await draftDefinition(
      dev.client,
      models,
      'model',
      {
        id: ids.article,
        kind: 'collection',
        apiKey: 'article',
        label: 'Article',
        localized: true,
        fields: [
          { apiKey: 'title', label: 'Title', type: 'string', required: true, localized: true },
          { apiKey: 'slug', label: 'Slug', type: 'string', unique: true },
          { apiKey: 'body', label: 'Body', type: 'string', localized: true },
          {
            apiKey: 'related',
            label: 'Related',
            type: 'relation',
            settings: { target: ids.article, cardinality: 'one' },
          },
          { apiKey: 'cover', label: 'Cover', type: 'media', settings: { allowedKinds: ['image'] } },
        ],
      },
      null,
    );
    await draftDefinition(
      dev.client,
      models,
      'model',
      {
        id: ids.page,
        kind: 'collection',
        apiKey: 'page',
        label: 'Page',
        fields: [
          { apiKey: 'title', label: 'Title', type: 'string', required: true },
          {
            apiKey: 'cards',
            label: 'Cards',
            type: 'component',
            settings: { component: ids.card, repeatable: true },
          },
        ],
      },
      null,
    );
    await draftDefinition(
      dev.client,
      models,
      'model',
      {
        id: ids.settings,
        kind: 'singleton',
        apiKey: 'settings',
        label: 'Settings',
        fields: [{ apiKey: 'siteName', label: 'Site name', type: 'string' }],
      },
      null,
    );
    await ship(dev.client, models);
    await promote(models);

    entries.kept = (
      await createEntry(dev.client, 'article', { title: 'Kept', slug: 'kept', body: 'Kept body' })
    ).id;
    entries.removed = (
      await createEntry(dev.client, 'article', { title: 'Removed', slug: 'removed', body: 'Removed body' })
    ).id;
    const articles = await createSet(dev.client, 'Articles');
    await addItem(dev.client, articles, 'article', entries.kept);
    await addItem(dev.client, articles, 'article', entries.removed);
    await ship(dev.client, articles);
    await promote(articles);
  });

  afterAll(async () => {
    await instances?.teardown();
  });

  /**
   * A page whose cards are stored as before item IDs existed: dev exports its workspace through the transfer
   * route, and the page comes back through the import route as a 0.8 export carries it (one card without
   * `__id`), under a new entry ID. Nothing is written to the database directly.
   */
  const importLegacyPage = async () => {
    const written = await createEntry(dev.client, 'page', {
      title: 'Landing',
      cards: [{ heading: 'With ID' }, { heading: 'Legacy' }],
    });
    const exported = await dev.client.request<string>('/api/admin/transfer/export');
    expect(exported.status).toBe(200);
    const lines = String(exported.body)
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Json);
    const original = lines.find((line) => line.type === 'entry' && line.id === written.id) as Json & {
      revisions: Array<Json & { id: string; parentRevisionId: string | null; data: Json }>;
      heads: Array<Json & { revisionId: string; data: Json }>;
    };
    const page = await getModel(dev.client, ids.page);
    const cardsField = page.definition.fields.find((field) => field.apiKey === 'cards')?.id as string;
    const stripSecond = (data: Json): Json => {
      const list = data[cardsField] as Array<Json>;
      return { ...data, [cardsField]: list.map((item, index) => (index === 1 ? omitId(item) : item)) };
    };
    const revisionIds = new Map(original.revisions.map((revision) => [revision.id, randomUUID()]));
    const id = randomUUID();
    const copy = {
      ...original,
      id,
      revisions: original.revisions.map((revision) => ({
        ...revision,
        id: revisionIds.get(revision.id),
        parentRevisionId: revision.parentRevisionId ? revisionIds.get(revision.parentRevisionId) : null,
        data: stripSecond(revision.data),
      })),
      heads: original.heads.map((head) => ({
        ...head,
        revisionId: revisionIds.get(head.revisionId),
        data: stripSecond(head.data),
      })),
    };
    const bundle = lines
      .filter((line) => line.type !== 'entry' && line.type !== 'end')
      .concat([copy])
      .concat(lines.filter((line) => line.type === 'end'))
      .map((line) => JSON.stringify(line))
      .join('\n');
    const started = await dev.client.request<{ importId: string }>('/api/admin/transfer/import', {
      method: 'POST',
      body: `${bundle}\n`,
      headers: { 'content-type': 'application/x-ndjson' },
    });
    const { importId } = answerOf<{ importId: string }>(started, 202, 'import the legacy page');
    await waitFor(
      async () => {
        const status = answerOf<{ status: string; lastError: string | null }>(
          await dev.client.get(`/api/admin/transfer/imports/${importId}`),
          200,
          'import status',
        );
        if (status.status === 'failed' || status.status === 'dead') {
          throw new Error(`import failed: ${String(status.lastError)}`);
        }
        return status.status === 'succeeded';
      },
      { timeoutMs: 60_000, description: 'the legacy page import to finish' },
    );
    // The page created through the API is deleted again: only the imported one goes into the set.
    answerOf(await dev.client.delete(`/api/admin/content/page/${written.id}`), 204, 'delete the API page');
    return { id, cardsField };
  };

  it('ships one set dev made through staging (pulled open, approved, one snapshot) to production', async () => {
    // Everything the set carries, made on dev the way a person would.
    folderId = answerOf<{ id: string }>(
      await dev.client.post('/api/admin/media/folders', { name: 'Covers' }),
      201,
      'folder',
    ).id;
    imageId = (await uploadImage(dev.client, folderId)).id;
    entries.fresh2 = (await createEntry(dev.client, 'article', { title: 'Second', slug: 'second' })).id;
    entries.fresh = (
      await createEntry(dev.client, 'article', {
        title: 'Fresh',
        slug: 'fresh',
        body: 'Fresh body',
        related: entries.fresh2,
        cover: imageId,
      })
    ).id;
    await editEntry(dev.client, 'article', entries.kept, { title: 'Kept, edited' });
    entries.settings = (await createEntry(dev.client, 'settings', { siteName: 'Shapio' })).id;
    const legacy = await importLegacyPage();
    entries.page = legacy.id;
    const devPage = await getEntry(dev.client, 'page', entries.page);
    const devCards = devPage.data.cards as Card[];
    cards.real = devCards[0]?.id ?? '';
    cards.legacyOnDev = devCards[1]?.id ?? '';
    expect(devCards.map((card) => card.heading)).toEqual(['With ID', 'Legacy']);

    const article = await getModel(dev.client, ids.article);
    sets.launch = await createSet(dev.client, 'Launch');
    await draftDefinition(
      dev.client,
      sets.launch,
      'model',
      {
        id: ids.tag,
        kind: 'collection',
        apiKey: 'tag',
        label: 'Tag',
        fields: [{ apiKey: 'name', label: 'Name', type: 'string', required: true }],
      },
      null,
    );
    await draftDefinition(
      dev.client,
      sets.launch,
      'model',
      {
        ...article.definition,
        fields: [
          ...article.definition.fields.map((field) =>
            field.apiKey === 'body' ? { ...field, type: 'richtext', settings: {}, editor: undefined } : field,
          ),
          { apiKey: 'summary', label: 'Summary', type: 'string', defaultValue: 'No summary' },
        ],
      },
      article.version,
    );
    await addItem(dev.client, sets.launch, 'article', entries.fresh);
    await addItem(dev.client, sets.launch, 'article', entries.fresh2);
    await addItem(dev.client, sets.launch, 'article', entries.kept);
    await addItem(dev.client, sets.launch, 'article', entries.removed, 'unpublish');
    await addItem(dev.client, sets.launch, 'settings', entries.settings);
    await addItem(dev.client, sets.launch, 'page', entries.page);
    await ship(dev.client, sets.launch);

    // Staging: the dry run, then the pull. The set arrives open and nothing of it is live.
    const plan = await dryRun(staging.client, environments.stagingFromDev, sets.launch);
    expect(plan.ok).toBe(true);
    expect(plan.media.files.map((file) => file.assetId)).toEqual([imageId]);
    const snapshotBefore = await currentSnapshot(staging.client);
    sets.stagingLaunch = await pullDone(staging.client, environments.stagingFromDev, sets.launch);
    expect(await getSet(staging.client, sets.stagingLaunch)).toMatchObject({ status: 'open' });
    expect((await staging.client.get(`/api/content/articles/${entries.fresh}`)).status).toBe(404);
    expect((await staging.client.get(`/api/admin/models/${ids.tag}`)).status).toBe(404);
    expect((await staging.client.get(`/api/admin/media/assets/${imageId}`)).status).toBe(404);
    expect((await staging.client.get(`/api/content/articles/${entries.removed}`)).status).toBe(200);
    expect(await currentSnapshot(staging.client)).toBe(snapshotBefore);

    // Without approval the set does not ship.
    const unapproved = await shipRequest(staging.client, sets.stagingLaunch);
    expect(unapproved.status).toBe(409);
    expect(errorCodeOf(unapproved)).toBe('CHANGE_SET_NOT_APPROVED');
    await approve(sets.stagingLaunch);
    const shipped = await ship(staging.client, sets.stagingLaunch);
    expect(await currentSnapshot(staging.client)).toBe(snapshotBefore + 1);
    expect(shipped.shippedSnapshot).toBe(snapshotBefore + 1);

    // Production pulls staging's shipped set.
    const atProduction = await pullDone(
      production.client,
      environments.productionFromStaging,
      sets.stagingLaunch,
    );
    const arrived = await getSet(production.client, atProduction);
    expect(arrived.promotedFrom?.origin).toMatchObject({
      url: dev.url,
      changeSetId: sets.launch,
      title: 'Launch',
      environmentName: null,
      // Every hop before the direct one is as the upstream reported it (security review L2).
      reportedByUpstream: true,
    });
    expect(arrived.promotedFrom?.via).toEqual([
      expect.objectContaining({
        url: staging.url,
        changeSetId: sets.stagingLaunch,
        environmentName: 'Staging',
      }),
    ]);
    await ship(production.client, atProduction);
  });

  it('serves the touched entries on staging and production as dev does, apart from timestamps', async () => {
    // A shipped asset is processed (dimensions, variants) by the target's worker after the ship.
    for (const instance of [staging, production]) {
      await waitFor(
        async () =>
          (await instance.client.get<{ status?: string }>(`/api/admin/media/assets/${imageId}`)).body
            .status === 'ready',
        { timeoutMs: 30_000, description: `the cover to be processed on ${instance.name}` },
      );
    }
    // Snapshot numbers are each instance's own. A non-localized entry new to production is written in
    // production's default locale (plan §5), so its `locale` is compared on its own.
    const restPaths = [
      { path: `/api/content/articles/${entries.fresh}?locale=en&populate=related`, localized: true },
      { path: `/api/content/articles/${entries.fresh2}?locale=en`, localized: true },
      { path: `/api/content/articles/${entries.kept}?locale=en`, localized: true },
      { path: '/api/content/settings?locale=en', localized: false },
      { path: `/api/content/pages/${entries.page}?locale=en`, localized: false },
    ];
    for (const { path, localized } of restPaths) {
      const on = async (instance: TestInstance) => {
        const body = answerOf<{ data: Json; meta: Json }>(
          await instance.client.get(path),
          200,
          `${instance.name} ${path}`,
        );
        const { snapshot: _snapshot, ...meta } = body.meta;
        const { locale, ...data } = body.data;
        return {
          locale,
          rest: withoutTimestamps(
            { data: localized ? body.data : withoutLegacyIds(data), meta },
            instance.url,
          ),
        };
      };
      const expected = await on(dev);
      const atStaging = await on(staging);
      const atProduction = await on(production);
      expect(atStaging.rest, `staging ${path}`).toEqual(expected.rest);
      expect(atProduction.rest, `production ${path}`).toEqual(expected.rest);
      expect(atStaging.locale).toBe('en');
      expect(atProduction.locale).toBe(localized ? 'en' : 'de');
    }
    for (const instance of [dev, staging, production]) {
      expect((await instance.client.get(`/api/content/articles/${entries.removed}`)).status).toBe(404);
    }
    // The cover's file is served by every instance, byte for byte.
    const fileOn = async (instance: TestInstance) => {
      const { data } = answerOf<{ data: { cover: { url: string } } }>(
        await instance.client.get(`/api/content/articles/${entries.fresh}?locale=en`),
        200,
        `${instance.name} cover`,
      );
      const response = await fetch(data.cover.url);
      expect(response.status, `${instance.name} ${data.cover.url}`).toBe(200);
      return Buffer.from(await response.arrayBuffer()).toString('base64');
    };
    const original = await fileOn(dev);
    expect(await fileOn(staging)).toBe(original);
    expect(await fileOn(production)).toBe(original);
    const query = `{ article(id: "${entries.fresh}", locale: "en") { title slug body { json html } summary related { id title } cover { id } } settings { siteName } }`;
    const graphql = async (instance: TestInstance) =>
      withoutTimestamps(
        answerOf(await instance.client.post('/api/graphql', { query }), 200, `${instance.name} graphql`),
        instance.url,
      );
    const expected = await graphql(dev);
    expect(expected).not.toHaveProperty('errors');
    expect(await graphql(staging)).toEqual(expected);
    expect(await graphql(production)).toEqual(expected);
    // The new field exists (empty: the entry predates it) and the body arrived converted to rich text.
    const fresh = (expected as { data: { article: { summary: unknown; body: { html: string } } } }).data
      .article;
    expect(fresh.summary).toBeNull();
    expect(fresh.body.html).toContain('Fresh body');
  });

  it('follows drafts, writes non-localized entries in the target default locale, and keeps media in its folder', async () => {
    for (const instance of [staging, production]) {
      for (const [modelKey, id] of [
        ['article', entries.fresh],
        ['article', entries.fresh2],
        ['article', entries.kept],
        ['page', entries.page],
      ] as const) {
        const entry = await getEntry(instance.client, modelKey, id);
        expect(entry.status, `${instance.name} ${modelKey} ${id}`).toBe('published');
      }
      const asset = answerOf<{ id: string; folderId: string | null }>(
        await instance.client.get(`/api/admin/media/assets/${imageId}`),
        200,
        `${instance.name} asset`,
      );
      expect(asset.folderId).toBe(folderId);
    }
    // A new non-localized entry takes the target's default locale.
    expect((await getEntry(production.client, 'page', entries.page, 'de')).locale).toBe('de');
    expect((await getEntry(staging.client, 'page', entries.page)).locale).toBe('en');
  });

  it('keeps upstream-written item IDs and derives legacy ones with each instance’s own key', async () => {
    const cardsOn = async (instance: TestInstance) =>
      answerOf<{ data: { cards: Card[] } }>(
        await instance.client.get(`/api/content/pages/${entries.page}`),
        200,
        `${instance.name} page`,
      ).data.cards;
    const devCards = await cardsOn(dev);
    const stagingCards = await cardsOn(staging);
    const productionCards = await cardsOn(production);
    for (const list of [devCards, stagingCards, productionCards]) {
      expect(list.map((card) => card.heading)).toEqual(['With ID', 'Legacy']);
    }
    expect(devCards[0]?.id).toBe(cards.real);
    expect(stagingCards[0]?.id).toBe(cards.real);
    expect(productionCards[0]?.id).toBe(cards.real);
    expect(devCards[1]?.id).toBe(cards.legacyOnDev);
    const legacyIds = [devCards[1]?.id, stagingCards[1]?.id, productionCards[1]?.id];
    expect(new Set(legacyIds).size).toBe(3);
  });

  it('passes the guard at both hops for a second set touching the same entries', async () => {
    await editEntry(dev.client, 'article', entries.kept, { title: 'Kept, again' });
    await editEntry(dev.client, 'page', entries.page, { title: 'Landing, again' });
    // Written after the new field existed: it takes the field's default.
    const later = await createEntry(dev.client, 'article', { title: 'Later', slug: 'later' });
    expect(later.data.summary).toBe('No summary');
    const set = await createSet(dev.client, 'Again');
    await addItem(dev.client, set, 'article', entries.kept);
    await addItem(dev.client, set, 'page', entries.page);
    await addItem(dev.client, set, 'article', later.id);
    await ship(dev.client, set);
    const plan = await dryRun(staging.client, environments.stagingFromDev, set);
    expect(plan.entries.map((entry) => entry.status).sort()).toEqual(['added', 'updated', 'updated']);
    await promote(set);
    for (const instance of [staging, production]) {
      expect((await getEntry(instance.client, 'article', entries.kept)).data).toMatchObject({
        title: 'Kept, again',
      });
      expect((await getEntry(instance.client, 'page', entries.page, 'en')).data).toMatchObject({
        title: 'Landing, again',
      });
      expect((await getEntry(instance.client, 'article', later.id)).data).toMatchObject({
        summary: 'No summary',
      });
    }
  });

  it('refuses sets pulled out of order and takes them in order', async () => {
    await editEntry(dev.client, 'article', entries.fresh2, { title: 'Second, v2' });
    const first = await createSet(dev.client, 'Second v2');
    await addItem(dev.client, first, 'article', entries.fresh2);
    await ship(dev.client, first);
    await editEntry(dev.client, 'article', entries.fresh2, { title: 'Second, v3' });
    const later = await createSet(dev.client, 'Second v3');
    await addItem(dev.client, later, 'article', entries.fresh2);
    await ship(dev.client, later);

    const outOfOrder = await dryRun(staging.client, environments.stagingFromDev, later);
    expect(outOfOrder.ok).toBe(false);
    expect(outOfOrder.entries).toEqual([
      expect.objectContaining({ entryId: entries.fresh2, status: 'conflict', reason: 'changedOnTarget' }),
    ]);
    expect(await pull(staging.client, environments.stagingFromDev, later)).toMatchObject({
      status: 'refused',
      changeSetId: null,
    });
    await promote(first);
    await promote(later);
    for (const instance of [staging, production]) {
      expect((await getEntry(instance.client, 'article', entries.fresh2)).data).toMatchObject({
        title: 'Second, v3',
      });
    }
  });

  it('keeps an approved arrived set as it is, and refuses its ship once the target moved', async () => {
    await editEntry(dev.client, 'article', entries.kept, { title: 'Kept, approved' });
    const set = await createSet(dev.client, 'Approved');
    await addItem(dev.client, set, 'article', entries.kept);
    await ship(dev.client, set);
    const arrived = await pullDone(staging.client, environments.stagingFromDev, set);
    await approve(arrived);

    const again = await staging.client.post('/api/admin/promotions', {
      environmentId: environments.stagingFromDev,
      changeSetId: set,
    });
    expect(again.status).toBe(409);
    expect(errorCodeOf(again)).toBe('PROMOTION_ALREADY_PULLED');
    expect((await getSet(staging.client, arrived)).approval).toMatchObject({
      status: 'approved',
      outdated: false,
    });

    // Someone on staging publishes the entry the set updates.
    await editEntry(staging.client, 'article', entries.kept, { title: 'Kept, edited on staging' });
    answerOf(
      await staging.client.post(`/api/admin/content/article/${entries.kept}/publish`, { locales: ['en'] }),
      200,
      'publish on staging',
    );
    const refused = await shipRequest(staging.client, arrived);
    expect(refused.status).toBe(409);
    expect(errorCodeOf(refused)).toBe('PROMOTION_TARGET_MOVED');
    expect(await getSet(staging.client, arrived)).toMatchObject({ status: 'open' });
    expect((await getEntry(staging.client, 'article', entries.kept)).data).toMatchObject({
      title: 'Kept, edited on staging',
    });
  });

  it('pulls a model created live on dev with the set that publishes its entries, and ships both at once', async () => {
    const modelId = answerOf<{ definitionId: string }>(
      await dev.client.post('/api/admin/models', {
        definition: {
          kind: 'collection',
          apiKey: 'event',
          label: 'Event',
          fields: [{ apiKey: 'name', label: 'Name', type: 'string', required: true }],
        },
      }),
      201,
      'create event live',
    ).definitionId;
    const event = await createEntry(dev.client, 'event', { name: 'Launch party' });
    const set = await createSet(dev.client, 'Events');
    await addItem(dev.client, set, 'event', event.id);
    await ship(dev.client, set);
    const plan = await dryRun(staging.client, environments.stagingFromDev, set);
    expect(plan.definitions).toEqual([
      expect.objectContaining({ id: modelId, action: 'create', dependency: true }),
    ]);
    await promote(set);
    for (const instance of [staging, production]) {
      expect((await getModel(instance.client, modelId)).definition.id).toBe(modelId);
      expect(await getEntry(instance.client, 'event', event.id, 'en')).toMatchObject({
        status: 'published',
        data: { name: 'Launch party' },
      });
    }
  });

  it('refuses a set with a shared definition to a puller without network schemaManage', async () => {
    const set = await createSet(dev.client, 'Shared');
    const glossary = randomUUID();
    answerOf(
      await dev.client.put(`/api/admin/change-sets/${set}/schema/${glossary}`, {
        category: 'model',
        definition: {
          id: glossary,
          kind: 'collection',
          apiKey: 'glossary',
          label: 'Glossary',
          fields: [{ apiKey: 'term', label: 'Term', type: 'string' }],
        },
        baseVersion: null,
        shared: true,
      }),
      200,
      'draft a shared model',
    );
    await ship(dev.client, set);
    // A workspace token on staging with every workspace right a pull needs, and no network rights.
    const grant = (action: string) => ({ action, modelId: null, condition: null, fieldIds: null });
    const role = answerOf<{ id: string }>(
      await staging.client.post('/api/admin/roles', {
        key: 'workspace-puller',
        name: 'Workspace puller',
        kind: 'admin',
        permissions: ['read', 'create', 'update', 'publish', 'changes.manage', 'schema.create'].map(grant),
      }),
      201,
      'puller role',
    ).id;
    const token = answerOf<{ token: string }>(
      await staging.client.post('/api/admin/tokens', { name: 'Puller', roleId: role }),
      201,
      'puller token',
    ).token;
    const puller = createClient(staging.url, token);
    const plan = await dryRun(puller, environments.stagingFromDev, set);
    expect(plan.ok).toBe(false);
    expect(plan.permissions.refused).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'definition', action: 'schema.create' })]),
    );
    expect(await pull(puller, environments.stagingFromDev, set)).toMatchObject({
      status: 'refused',
      changeSetId: null,
    });
  });

  it('refuses an upstream on another version and plain http, with the stated messages', async () => {
    const [major, minor] = SHAPIO_VERSION.split('.').map(Number);
    const other = `${major}.${(minor ?? 0) + 1}.0`;
    const proxy = await startVersionProxy(dev.url, other);
    try {
      const environmentId = answerOf<{ id: string }>(
        await staging.client.post('/api/admin/environments', {
          name: 'Dev, upgraded',
          url: proxy.url,
          upstreamSiteKey: dev.workspaceKey,
          token: dev.token,
          allowPrivateNetwork: true,
        }),
        201,
        'environment through the proxy',
      ).id;
      const tested = answerOf<{ ok: boolean; checks: Array<{ name: string; ok: boolean; message: string }> }>(
        await staging.client.post(`/api/admin/environments/${environmentId}/test`),
        200,
        'test',
      );
      const message = `The upstream runs Shapio ${other}; this instance runs ${SHAPIO_VERSION}. Both must run the same ${major}.${minor}.x version to pull.`;
      expect(tested.ok).toBe(false);
      expect(tested.checks).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'version', ok: false, message })]),
      );
      const refused = await staging.client.post(`/api/admin/environments/${environmentId}/dry-run`, {
        changeSetId: sets.launch,
      });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ error: { code: 'PROMOTION_VERSION_MISMATCH', message } });
    } finally {
      await proxy.close();
    }

    const insecure =
      'Use https. Plain http is allowed only to a private address listed in OUTBOUND_PRIVATE_NETWORK_ALLOWLIST, with "Allow private network" on.';
    // Plain http to this machine without "Allow private network", and to a public host.
    for (const body of [
      { url: dev.url, allowPrivateNetwork: false },
      { url: 'http://example.com', allowPrivateNetwork: true },
    ]) {
      const answer = await staging.client.post('/api/admin/environments', {
        name: `Plain ${randomUUID()}`,
        upstreamSiteKey: dev.workspaceKey,
        token: dev.token,
        ...body,
      });
      expect(answer.status, JSON.stringify(body)).toBe(400);
      expect(answer.body).toMatchObject({ error: { code: 'ENVIRONMENT_INSECURE_URL', message: insecure } });
    }
  });

  it("reads a pulled schema change at the target's previous schema version, by parameter and by pinned token", async () => {
    // Production's schema version before the next pulled change, as its delivery reports it.
    const current = await production.client.get(`/api/content/articles/${entries.fresh}?locale=en`);
    expect(current.status).toBe(200);
    const head = await fetch(`${production.url}/api/content/articles/${entries.fresh}?locale=en`, {
      headers: { authorization: `Bearer ${production.token}` },
    });
    await head.body?.cancel();
    const before = head.headers.get('shapio-schema-version-current') ?? '';
    const [schemaId, version] = before.split(':');
    expect(Number(version)).toBeGreaterThan(0);
    const reader = answerOf<{ id: string }>(
      await production.client.post('/api/admin/roles', {
        key: 'pinned-reader',
        name: 'Pinned reader',
        kind: 'delivery',
        permissions: [{ action: 'read', modelId: ids.article, condition: null, fieldIds: null }],
      }),
      201,
      'delivery role',
    ).id;
    const pinned = answerOf<{ token: string }>(
      await production.client.post('/api/admin/tokens', {
        name: 'Pinned',
        roleId: reader,
        pinnedSchemaVersion: Number(version),
      }),
      201,
      'pinned token',
    ).token;

    // Dev adds a field to article; the change travels to production.
    const article = await getModel(dev.client, ids.article);
    const set = await createSet(dev.client, 'Subtitle');
    await draftDefinition(
      dev.client,
      set,
      'model',
      {
        ...article.definition,
        fields: [...article.definition.fields, { apiKey: 'subtitle', label: 'Subtitle', type: 'string' }],
      },
      article.version,
    );
    await ship(dev.client, set);
    await promote(set);
    const now = await production.client.get<{ data: Json }>(
      `/api/content/articles/${entries.fresh}?locale=en`,
    );
    expect(now.body.data).toHaveProperty('subtitle');

    const atBefore = await production.client.get<{ data: Json }>(
      `/api/content/articles/${entries.fresh}?locale=en&schemaVersion=${schemaId}:${version}`,
    );
    expect(atBefore.status).toBe(200);
    expect(atBefore.body.data).not.toHaveProperty('subtitle');
    expect(atBefore.body.data).toMatchObject({ title: 'Fresh' });
    const byToken = createClient(production.url, pinned);
    const read = await byToken.get<{ data: Json }>(`/api/content/articles/${entries.fresh}?locale=en`);
    expect(read.status).toBe(200);
    expect(read.body.data).not.toHaveProperty('subtitle');
    expect(read.body.data).toMatchObject({ title: 'Fresh' });
  });

  it('reports a unique value an entry on the target already holds as a dry-run conflict', async () => {
    await createEntry(staging.client, 'article', { title: 'Taken here', slug: 'taken' }, true);
    const clash = await createEntry(dev.client, 'article', { title: 'Taken there', slug: 'taken' });
    const set = await createSet(dev.client, 'Clash');
    await addItem(dev.client, set, 'article', clash.id);
    await ship(dev.client, set);
    const plan = await dryRun(staging.client, environments.stagingFromDev, set);
    expect(plan.ok).toBe(false);
    expect(plan.entries).toEqual([
      expect.objectContaining({ entryId: clash.id, status: 'conflict', reason: 'uniqueTaken' }),
    ]);
  });
});

/** The page's legacy card has an ID each instance derives itself (checked in its own test). */
const withoutLegacyIds = (data: Json): Json =>
  Array.isArray(data.cards)
    ? {
        ...data,
        cards: (data.cards as Json[]).map((card, index) =>
          index === 1 ? Object.fromEntries(Object.entries(card).filter(([key]) => key !== 'id')) : card,
        ),
      }
    : data;

const omitId = (item: Json): Json =>
  Object.fromEntries(Object.entries(item).filter(([key]) => key !== '__id'));
