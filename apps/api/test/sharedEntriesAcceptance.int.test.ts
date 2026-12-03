import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createClient,
  startInstances,
  type InstanceClient,
  type TestInstance,
  type TestInstances,
} from './helpers/instances.js';
import { startReceiver, type Receiver } from './helpers/publishing.js';
import { waitFor } from './helpers/waitFor.js';

/**
 * Acceptance of shared entries (plan shared-content §8) on real spawned instances, through routes and the
 * instance's own worker only. One instance holds the home and two reading workspaces (B and C); a fourth (D)
 * is created after the home was set. A second instance receives B's export after the home was restored.
 * Pulling change sets that hold or link to shared entries between two instances is covered by
 * sharedEntriesPromotion.int.test.ts.
 */
type Json = Record<string, unknown>;
type Answer = { status: number; body: unknown };
type Entry = { id: string; version: number; status: string; data: Json };
type Model = { version: number; definition: { id: string } & Json; home: { siteId: string } | null };
type ErrorBody = { error: { code: string; message: string; details?: unknown } };
type ChangesBody = {
  items: Array<{ id: string; modelKey: string; routeKey: string; locales: Array<{ change: string }> }>;
};

const answerOf = <T>(answer: Answer, status: number, what: string): T => {
  if (answer.status !== status) {
    throw new Error(`${what}: expected ${status}, got ${answer.status} ${JSON.stringify(answer.body)}`);
  }
  return answer.body as T;
};

const errorOf = (answer: Answer) => (answer.body as ErrorBody).error;

const createEntry = async (client: InstanceClient, modelKey: string, data: Json, publish: boolean) =>
  answerOf<Entry>(
    await client.post(`/api/admin/content/${modelKey}`, { locale: 'en', data, publish }),
    201,
    `create ${modelKey}`,
  );

const getModel = async (client: InstanceClient, id: string) =>
  answerOf<Model>(await client.get(`/api/admin/models/${id}`), 200, `model ${id}`);

const createShared = async (client: InstanceClient, definition: Json) => {
  const { definitionId } = answerOf<{ definitionId: string }>(
    await client.post('/api/admin/models', { definition, scope: 'network' }),
    201,
    `create ${String(definition.apiKey)}`,
  );
  return getModel(client, definitionId);
};

const setHome = async (client: InstanceClient, modelId: string, siteId: string | null) =>
  client.put(`/api/admin/models/${modelId}/home`, {
    siteId,
    version: (await getModel(client, modelId)).version,
  });

const currentSnapshot = async (client: InstanceClient) =>
  answerOf<{ snapshot: number }>(await client.get('/api/snapshots/current'), 200, 'current snapshot')
    .snapshot;

const exportWorkspace = async (client: InstanceClient) => {
  const exported = await client.request<string>('/api/admin/transfer/export');
  expect(exported.status).toBe(200);
  return String(exported.body);
};

/** Imports an NDJSON bundle through the route and waits for the import job; returns its final status. */
const importBundle = async (client: InstanceClient, bundle: string) => {
  const started = answerOf<{ importId: string }>(
    await client.request('/api/admin/transfer/import', {
      method: 'POST',
      body: bundle,
      headers: { 'content-type': 'application/x-ndjson' },
    }),
    202,
    'import',
  );
  return waitFor(
    async () => {
      const status = answerOf<{ status: string; lastError: string | null }>(
        await client.get(`/api/admin/transfer/imports/${started.importId}`),
        200,
        'import status',
      );
      return ['succeeded', 'failed', 'dead'].includes(status.status) ? status : undefined;
    },
    { timeoutMs: 60_000, description: 'the import to finish' },
  );
};

const dryRunImport = async (client: InstanceClient, bundle: string) =>
  client.request<{ diff: { conflicts: number; entries: unknown } }>(
    '/api/admin/transfer/import?dryRun=true',
    {
      method: 'POST',
      body: bundle,
      headers: { 'content-type': 'application/x-ndjson' },
    },
  );

describe('shared entries on a running instance', { timeout: 600_000 }, () => {
  let instances: TestInstances;
  let instance: TestInstance;
  let receiver: Receiver;
  const on = {} as Record<'home' | 'b' | 'c', InstanceClient>;
  const sites = { home: '', b: '', c: '' };
  const ids = { author: '', post: '' };
  const authors = { ada: '', dan: '' };
  const posts = { b: '', c: '' };

  beforeAll(async () => {
    receiver = await startReceiver();
    instances = await startInstances([{ name: 'main' }, { name: 'copy' }], {
      env: { OUTBOUND_PRIVATE_NETWORK_ALLOWLIST: '127.0.0.1/32' },
    });
    instance = instances.get('main');
    on.home = instance.client;
    sites.home = answerOf<Array<{ id: string; isPrimary: boolean }>>(
      await on.home.get('/api/admin/workspaces'),
      200,
      'workspaces',
    ).find((site) => site.isPrimary)?.id as string;
    sites.b = (await instance.createWorkspace('blog', 'Blog')).id;
    sites.c = (await instance.createWorkspace('shop', 'Shop')).id;
    on.b = instance.clientFor('blog');
    on.c = instance.clientFor('shop');

    ids.author = (
      await createShared(on.home, {
        kind: 'collection',
        apiKey: 'author',
        label: 'Author',
        fields: [{ apiKey: 'name', label: 'Name', type: 'string', required: true }],
      })
    ).definition.id;
    ids.post = (
      await createShared(on.home, {
        kind: 'collection',
        apiKey: 'post',
        label: 'Post',
        fields: [
          { apiKey: 'title', label: 'Title', type: 'string', required: true },
          {
            apiKey: 'author',
            label: 'Author',
            type: 'relation',
            settings: { target: ids.author, cardinality: 'one' },
          },
        ],
      })
    ).definition.id;
    answerOf(await setHome(on.home, ids.author, sites.home), 200, 'set the home');
  });

  afterAll(async () => {
    await instances?.teardown();
    await receiver?.close();
  });

  it('serves the home’s published authors to B and C over REST and GraphQL, links posts to them, never a draft', async () => {
    authors.ada = (await createEntry(on.home, 'author', { name: 'Ada' }, true)).id;
    authors.dan = (await createEntry(on.home, 'author', { name: 'Draft Dan' }, false)).id;
    posts.b = (await createEntry(on.b, 'post', { title: 'In the blog', author: authors.ada }, true)).id;
    posts.c = (await createEntry(on.c, 'post', { title: 'In the shop', author: authors.ada }, true)).id;

    for (const [reader, postId] of [
      [on.b, posts.b],
      [on.c, posts.c],
    ] as const) {
      const listed = answerOf<{ data: Array<{ id: string; name: string }> }>(
        await reader.get('/api/content/authors'),
        200,
        'authors',
      );
      expect(listed.data.map((author) => author.name)).toEqual(['Ada']);
      expect((await reader.get(`/api/content/authors/${authors.dan}`)).status).toBe(404);
      expect((await reader.get(`/api/admin/content/author/${authors.dan}`)).status).toBe(404);
      const post = answerOf<{ data: { author: { name: string } | null } }>(
        await reader.get(`/api/content/posts/${postId}?populate=author`),
        200,
        'post',
      );
      expect(post.data.author?.name).toBe('Ada');
      const graphql = answerOf<{ data: { authors: { nodes: Array<{ name: string }> } } }>(
        await reader.post('/api/graphql', { query: '{ authors { nodes { name } } }' }),
        200,
        'graphql',
      );
      expect(graphql.data.authors.nodes.map((author) => author.name)).toEqual(['Ada']);
      // Drafts mode in the reading workspace still reads the home's published entries only.
      const drafts = answerOf<{ data: Array<{ name: string }> }>(
        await reader.get('/api/content/authors?publicationState=draft'),
        200,
        'authors in drafts mode',
      );
      expect(drafts.data.map((author) => author.name)).toEqual(['Ada']);
      expect((await reader.get(`/api/content/authors/${authors.dan}?publicationState=draft`)).status).toBe(
        404,
      );
      const draftGraphql = answerOf<{ data: { authors: { nodes: Array<{ name: string }> } } }>(
        await reader.post('/api/graphql', {
          query: '{ authors(publicationState: DRAFT) { nodes { name } } }',
        }),
        200,
        'graphql drafts',
      );
      expect(draftGraphql.data.authors.nodes.map((author) => author.name)).toEqual(['Ada']);
    }
  });

  it('refuses every write to a shared entry from B, and leaves the home as it was', async () => {
    const before = answerOf<Entry>(await on.home.get(`/api/admin/content/author/${authors.ada}`), 200, 'ada');
    const writes: Array<[string, () => Promise<Answer>]> = [
      ['create', () => on.b.post('/api/admin/content/author', { locale: 'en', data: { name: 'From B' } })],
      [
        'update',
        () =>
          on.b.put(`/api/admin/content/author/${authors.ada}`, {
            locale: 'en',
            expectedVersion: before.version,
            data: { name: 'Changed from B' },
          }),
      ],
      ['publish', () => on.b.post(`/api/admin/content/author/${authors.dan}/publish`, {})],
      ['unpublish', () => on.b.post(`/api/admin/content/author/${authors.ada}/unpublish`, {})],
      ['delete', () => on.b.delete(`/api/admin/content/author/${authors.ada}`)],
      [
        'graphql',
        () =>
          on.b.post('/api/graphql', {
            query: `mutation { updateAuthor(id: "${authors.ada}", expectedVersion: ${before.version}, data: { name: "x" }) { id } }`,
          }),
      ],
    ];
    for (const [name, write] of writes) {
      const answer = await write();
      if (name === 'graphql') {
        // B's schema has no mutations for a type homed elsewhere.
        expect(JSON.stringify(answer.body), name).toMatch(/updateAuthor/);
        expect((answer.body as { errors?: unknown[] }).errors?.length, name).toBeGreaterThan(0);
        continue;
      }
      expect(answer.status, `${name}: ${JSON.stringify(answer.body)}`).toBe(403);
      expect(errorOf(answer).code, name).toBe('SHARED_ENTRY_HOME_ONLY');
    }
    const after = answerOf<Entry>(await on.home.get(`/api/admin/content/author/${authors.ada}`), 200, 'ada');
    expect(after).toEqual(before);
    expect(
      answerOf<Entry>(await on.home.get(`/api/admin/content/author/${authors.dan}`), 200, 'dan').status,
    ).toBe('draft');
  });

  it('runs a deploy flow: B pins a number, the home publishes, the fan-out notifies B, the pin keeps the old author', async () => {
    answerOf(
      await on.b.post('/api/admin/webhooks', {
        name: 'Blog site',
        url: `${receiver.url}/hooks`,
        events: ['shared_entries.*'],
        allowPrivateNetwork: true,
      }),
      201,
      'webhook',
    );
    answerOf(
      await on.b.post('/api/admin/deployments/connections', {
        name: 'Blog build',
        provider: 'generic_webhook',
        settings: { url: `${receiver.url}/build` },
        secrets: {},
        triggerPolicy: ['publish'],
        debounceSeconds: 0,
        allowPrivateNetwork: true,
      }),
      201,
      'deployment connection',
    );
    const pinned = await currentSnapshot(on.b);
    expect(
      answerOf<{ data: { name: string } }>(
        await on.b.get(`/api/content/authors/${authors.ada}?snapshot=${pinned}`),
        200,
        'pinned read',
      ).data.name,
    ).toBe('Ada');

    const ada = answerOf<Entry>(await on.home.get(`/api/admin/content/author/${authors.ada}`), 200, 'ada');
    answerOf(
      await on.home.put(`/api/admin/content/author/${authors.ada}`, {
        locale: 'en',
        expectedVersion: ada.version,
        data: { name: 'Ada Lovelace' },
      }),
      200,
      'edit ada',
    );
    answerOf(await on.home.post(`/api/admin/content/author/${authors.ada}/publish`, {}), 200, 'publish ada');

    // The instance's own worker runs the fan-out: B takes a new number linked to the home's.
    const next = await waitFor(
      async () => {
        const now = await currentSnapshot(on.b);
        return now > pinned ? now : undefined;
      },
      { timeoutMs: 30_000, description: 'B to take a number for the home’s publish' },
    );
    await waitFor(async () => receiver.requests.some((request) => request.path === '/hooks'), {
      timeoutMs: 30_000,
      description: "B's webhook to receive shared_entries.changed",
    });
    await waitFor(async () => receiver.requests.some((request) => request.path === '/build'), {
      timeoutMs: 30_000,
      description: "B's deployment connection to be called",
    });
    const hook = receiver.requests.find((request) => request.path === '/hooks');
    expect(hook?.headers['x-shapio-event']).toBe('shared_entries.changed');
    expect(JSON.parse(hook?.body ?? '{}')).toMatchObject({
      type: 'shared_entries.changed',
      data: { home: { id: sites.home }, models: [{ modelKey: 'author', routeKey: 'authors' }] },
    });

    const changes = answerOf<ChangesBody>(
      await on.b.get(`/api/snapshots/changes?from=${pinned}&to=${next}`),
      200,
      'changes',
    );
    expect(changes.items).toEqual([
      expect.objectContaining({ id: authors.ada, modelKey: 'author', routeKey: 'authors' }),
    ]);
    const read = async (snapshot: number) =>
      answerOf<{ data: { name: string } }>(
        await on.b.get(`/api/content/authors/${authors.ada}?snapshot=${snapshot}`),
        200,
        `read at ${snapshot}`,
      ).data.name;
    expect(await read(pinned)).toBe('Ada');
    expect(await read(next)).toBe('Ada Lovelace');

    // D, created after the home was set, reads the authors from its first number.
    const d = await instance.createWorkspace('docs', 'Docs');
    const onD = instance.clientFor(d.key);
    const first = await currentSnapshot(onD);
    const atFirst = answerOf<{ data: Array<{ name: string }> }>(
      await onD.get(`/api/content/authors?snapshot=${first}`),
      200,
      'D at its first number',
    );
    expect(atFirst.data.map((author) => author.name)).toEqual(['Ada Lovelace']);
  });

  it('protects linked home entries with counts only; a B draft link does not block, and then fails B’s publish', async () => {
    // A token of the home workspace only: it learns counts, never another workspace's entries.
    const roles = answerOf<Array<{ id: string; key: string }>>(
      await on.home.get('/api/admin/roles'),
      200,
      'roles',
    );
    const adminRole = roles.find((role) => role.key === 'admin')?.id as string;
    const homeOnly = createClient(
      instance.url,
      answerOf<{ token: string }>(
        await on.home.post('/api/admin/tokens', { name: 'Home only', roleId: adminRole }),
        201,
        'home token',
      ).token,
    );
    const refused = await homeOnly.delete(`/api/admin/content/author/${authors.ada}`);
    expect(refused.status).toBe(409);
    expect(errorOf(refused)).toMatchObject({
      code: 'ENTRY_REFERENCED',
      details: { otherWorkspaces: { entries: 2 } },
    });
    const text = JSON.stringify(refused.body);
    for (const hidden of [posts.b, posts.c, 'blog', 'shop', 'Blog', 'Shop', ids.post]) {
      expect(text).not.toContain(hidden);
    }

    const bea = (await createEntry(on.home, 'author', { name: 'Bea' }, true)).id;
    const waiting = (await createEntry(on.b, 'post', { title: 'Waiting', author: bea }, false)).id;
    answerOf(await homeOnly.delete(`/api/admin/content/author/${bea}`), 204, 'delete bea');
    const publish = await on.b.post(`/api/admin/content/post/${waiting}/publish`, {});
    expect(publish.status).toBe(422);
    expect((errorOf(publish).details as { issues: Array<{ path: string; code: string }> }).issues).toEqual([
      expect.objectContaining({ path: '/author', code: 'RELATION_TARGET_MISSING' }),
    ]);
  });

  it("moves B's export onto a second instance after the home, links intact; shared entries outside the home are refused", async () => {
    const copy = instances.get('copy');
    const homeBundle = await exportWorkspace(on.home);
    const blogBundle = await exportWorkspace(on.b);
    await copy.createWorkspace('blog', 'Blog');
    const copyBlog = copy.clientFor('blog');

    expect(await importBundle(copy.client, homeBundle)).toMatchObject({ status: 'succeeded' });
    answerOf(await setHome(copy.client, ids.author, (await primaryOf(copy.client)).id), 200, 'home on copy');
    // The home's entries never go into another workspace: the plan refuses them.
    const refused = await dryRunImport(copyBlog, homeBundle);
    expect(refused.status, JSON.stringify(refused.body)).toBe(200);
    expect(refused.body.diff.conflicts).toBeGreaterThan(0);
    expect(JSON.stringify(refused.body.diff.entries)).toContain('home workspace');

    expect(await importBundle(copyBlog, blogBundle)).toMatchObject({ status: 'succeeded' });
    const post = answerOf<{ data: { author: { id: string; name: string } | null } }>(
      await copyBlog.get(`/api/content/posts/${posts.b}?populate=author`),
      200,
      'post on the copy',
    );
    expect(post.data.author).toMatchObject({ id: authors.ada, name: 'Ada Lovelace' });
    expect((await copyBlog.get(`/api/admin/content/author/${authors.ada}?locale=en`)).status).toBe(200);
    expect(
      answerOf<{ data: Array<{ id: string }> }>(
        await copyBlog.get('/api/content/authors'),
        200,
        'authors',
      ).data.map((author) => author.id),
    ).toEqual([authors.ada]);
  });

  it('refuses re-parenting a type with entries in B under the homed type, and a home set without rights there', async () => {
    // A homed type whose fields need no conversion of the moving type's entries.
    const contributor = await createShared(on.home, {
      kind: 'collection',
      apiKey: 'contributor',
      label: 'Contributor',
      fields: [{ apiKey: 'bio', label: 'Bio', type: 'string' }],
    });
    answerOf(await setHome(on.home, contributor.definition.id, sites.home), 200, 'home of contributor');
    const person = await createShared(on.home, {
      kind: 'collection',
      apiKey: 'person',
      label: 'Person',
      fields: [{ apiKey: 'nickname', label: 'Nickname', type: 'string' }],
    });
    await createEntry(on.b, 'person', { nickname: 'In B' }, true);
    const reparent = await on.home.put(`/api/admin/models/${person.definition.id}`, {
      definition: { ...person.definition, extends: contributor.definition.id },
      expectedVersion: person.version,
      acknowledgeBreaking: true,
      acknowledgeDestructive: true,
    });
    expect(reparent.status, JSON.stringify(reparent.body)).toBe(409);
    expect(errorOf(reparent)).toMatchObject({
      code: 'HOME_IN_USE',
      details: { reason: 'entriesElsewhere', entries: 1 },
    });
    expect((await getModel(on.home, person.definition.id)).definition.extends).toBeUndefined();

    const note = await createShared(on.home, {
      kind: 'collection',
      apiKey: 'note',
      label: 'Note',
      fields: [{ apiKey: 'text', label: 'Text', type: 'string' }],
    });
    const grant = (action: string, modelId: string | null) => ({
      action,
      modelId,
      condition: null,
      fieldIds: null,
    });
    const role = answerOf<{ id: string }>(
      await on.home.post('/api/admin/roles', {
        key: 'schema-only',
        name: 'Schema only',
        kind: 'admin',
        permissions: [grant('schema.create', null), grant('schemaManage', note.definition.id)],
      }),
      201,
      'schema-only role',
    ).id;
    const schemaOnly = createClient(
      instance.url,
      answerOf<{ token: string }>(
        await on.home.post('/api/admin/tokens', { name: 'Schema only', roleId: role, network: true }),
        201,
        'schema-only token',
      ).token,
    );
    const refused = await setHome(schemaOnly, note.definition.id, sites.b);
    expect(refused.status).toBe(403);
    expect(errorOf(refused).code).toBe('HOME_FORBIDDEN');
    expect((await getModel(on.home, note.definition.id)).home).toBeNull();
  });
});

const primaryOf = async (client: InstanceClient) =>
  answerOf<Array<{ id: string; isPrimary: boolean }>>(
    await client.get('/api/admin/workspaces'),
    200,
    'workspaces',
  ).find((site) => site.isPrimary) as { id: string };
