import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRIMARY_SITE_ID } from '../src/constants/sites.js';
import { startInstances, type InstanceClient, type TestInstances } from './helpers/instances.js';
import { createRoleToken } from './helpers/schemaAdmin.js';
import { waitFor } from './helpers/waitFor.js';

/**
 * Pulling change sets and shared entries (plan shared-content D9, promotion §7): both instances keep `author`
 * homed in their primary workspace (`default`) and the blog's posts link to authors. A set shipped in the home
 * is pulled into the target's home and ships there, and the target's reading workspaces get a new snapshot
 * number. A blog set whose posts link to home entries pulls and ships when those entries exist in the target's
 * home, and its dry run says so when one does not. A set carrying entries of a type homed in another workspace
 * of the target is refused per item (`homeElsewhere`).
 */
type ChangeSet = { id: string; status: string; version: number; error: unknown };
type Promotion = { id: string; status: string; changeSetId: string | null; error: unknown };
type PlanEntry = { entryId: string; status: string; reason: string | null; detail: string | null };
type Plan = { ok: boolean; entries: PlanEntry[] };
type Entry = { id: string; version: number; status: string; data: Record<string, unknown> };

const answerOf = <T>(answer: { status: number; body: unknown }, status: number, what: string): T => {
  if (answer.status !== status) {
    throw new Error(`${what}: expected ${status}, got ${answer.status} ${JSON.stringify(answer.body)}`);
  }
  return answer.body as T;
};

const getSet = async (client: InstanceClient, id: string) =>
  answerOf<ChangeSet>(await client.get(`/api/admin/change-sets/${id}`), 200, `get set ${id}`);

/** Ships a set and waits until the instance's own worker finished it. */
const ship = async (client: InstanceClient, id: string) => {
  const answer = await client.post(`/api/admin/change-sets/${id}/ship`, {
    expectedVersion: (await getSet(client, id)).version,
    acknowledgeBreaking: true,
    acknowledgeDestructive: true,
  });
  if (answer.status !== 200 && answer.status !== 202) {
    throw new Error(`ship ${id}: ${answer.status} ${JSON.stringify(answer.body)}`);
  }
  const done = await waitFor(
    async () => {
      const set = await getSet(client, id);
      return set.status === 'shipped' || set.status === 'failed' ? set : undefined;
    },
    { timeoutMs: 60_000, description: `set ${id} to ship` },
  );
  expect(done).toMatchObject({ status: 'shipped', error: null });
};

const createSet = async (client: InstanceClient, title: string) =>
  answerOf<ChangeSet>(await client.post('/api/admin/change-sets', { title }), 201, `create set ${title}`).id;

const addItem = async (client: InstanceClient, setId: string, modelKey: string, entryId: string) =>
  answerOf(
    await client.post(`/api/admin/change-sets/${setId}/items`, {
      modelKey,
      entryId,
      locale: 'en',
      action: 'publish',
    }),
    200,
    `add ${entryId}`,
  );

const createEntry = async (client: InstanceClient, modelKey: string, data: Record<string, unknown>) =>
  answerOf<Entry>(
    await client.post(`/api/admin/content/${modelKey}`, { locale: 'en', data }),
    201,
    `create ${modelKey}`,
  );

/** A set on one workspace of dev with these entries, shipped. */
const shipEntries = async (client: InstanceClient, title: string, modelKey: string, entryIds: string[]) => {
  const set = await createSet(client, title);
  for (const id of entryIds) {
    await addItem(client, set, modelKey, id);
  }
  await ship(client, set);
  return set;
};

const setHome = async (client: InstanceClient, modelId: string, siteId: string) => {
  const model = answerOf<{ version: number }>(await client.get(`/api/admin/models/${modelId}`), 200, 'model');
  answerOf(
    await client.put(`/api/admin/models/${modelId}/home`, { siteId, version: model.version }),
    200,
    'set home',
  );
};

const currentSnapshot = async (client: InstanceClient) =>
  answerOf<{ snapshot: number }>(await client.get('/api/snapshots/current'), 200, 'current snapshot')
    .snapshot;

describe('pulling change sets that hold or link to shared entries', { timeout: 300_000 }, () => {
  let instances: TestInstances;
  const dev = {} as Record<'home' | 'blog', InstanceClient>;
  const target = {} as Record<'home' | 'blog', InstanceClient>;
  /** Environments on the target, by target workspace and upstream workspace. */
  const environments = { homeFromHome: '', blogFromBlog: '', blogFromHome: '' };
  const ids = { author: randomUUID(), post: randomUUID() };
  const entries = { ada: '', bob: '', withAda: '', withBob: '' };
  const sets = { bob: '', withBob: '' };

  const dryRun = async (client: InstanceClient, environmentId: string, changeSetId: string) =>
    answerOf<Plan>(
      await client.post(`/api/admin/environments/${environmentId}/dry-run`, { changeSetId }),
      200,
      'dry run',
    );

  /** Pulls an upstream set into a target workspace and waits until the pull ended. */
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

  const pullAndShip = async (client: InstanceClient, environmentId: string, changeSetId: string) => {
    expect((await dryRun(client, environmentId, changeSetId)).ok).toBe(true);
    const done = await pull(client, environmentId, changeSetId);
    expect(done).toMatchObject({ status: 'done', error: null });
    await ship(client, done.changeSetId as string);
  };

  beforeAll(async () => {
    instances = await startInstances([{ name: 'dev' }, { name: 'target' }], {
      env: { OUTBOUND_PRIVATE_NETWORK_ALLOWLIST: '127.0.0.1/32' },
    });
    const upstream = instances.get('dev');
    const downstream = instances.get('target');
    await upstream.createWorkspace('blog', 'Blog');
    await downstream.createWorkspace('blog', 'Blog');
    dev.home = upstream.client;
    dev.blog = upstream.clientFor('blog');
    target.home = downstream.client;
    target.blog = downstream.clientFor('blog');
    const environment = async (client: InstanceClient, upstreamSiteKey: string) =>
      answerOf<{ id: string }>(
        await client.post('/api/admin/environments', {
          name: `Dev ${upstreamSiteKey}`,
          url: upstream.url,
          upstreamSiteKey,
          token: upstream.token,
          allowPrivateNetwork: true,
        }),
        201,
        'create environment',
      ).id;
    environments.homeFromHome = await environment(target.home, upstream.workspaceKey);
    environments.blogFromBlog = await environment(target.blog, 'blog');
    environments.blogFromHome = await environment(target.blog, upstream.workspaceKey);

    // The same shared models on both instances, pulled like everything else; each instance sets its own home.
    const models = await createSet(dev.home, 'Models');
    const draft = async (definition: Record<string, unknown>) =>
      answerOf(
        await dev.home.put(`/api/admin/change-sets/${models}/schema/${String(definition.id)}`, {
          category: 'model',
          definition,
          baseVersion: null,
          shared: true,
        }),
        200,
        `draft ${String(definition.apiKey)}`,
      );
    await draft({
      id: ids.author,
      kind: 'collection',
      apiKey: 'author',
      label: 'Author',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string', required: true }],
    });
    await draft({
      id: ids.post,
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
    });
    await ship(dev.home, models);
    await pullAndShip(target.home, environments.homeFromHome, models);
    await setHome(dev.home, ids.author, PRIMARY_SITE_ID);
    await setHome(target.home, ids.author, PRIMARY_SITE_ID);
  });

  afterAll(async () => {
    await instances?.teardown();
  });

  it("ships a set pulled into the home, and the target's reading workspaces get a new snapshot number", async () => {
    entries.ada = (await createEntry(dev.home, 'author', { name: 'Ada' })).id;
    const set = await shipEntries(dev.home, 'Ada', 'author', [entries.ada]);
    const before = await currentSnapshot(target.blog);
    await pullAndShip(target.home, environments.homeFromHome, set);
    expect(
      (await target.home.get<Entry>(`/api/admin/content/author/${entries.ada}?locale=en`)).body,
    ).toMatchObject({ status: 'published', data: { name: 'Ada' } });
    await waitFor(async () => (await currentSnapshot(target.blog)) > before, {
      timeoutMs: 30_000,
      description: 'the blog to get a snapshot number for the home’s publish',
    });
    const author = answerOf<{ data: Array<{ name: string }> }>(
      await target.blog.get('/api/content/authors'),
      200,
      'blog authors',
    );
    expect(author.data.map((item) => item.name)).toEqual(['Ada']);
  });

  it("pulls and ships a blog set whose posts link to the home's entries", async () => {
    entries.withAda = (await createEntry(dev.blog, 'post', { title: 'With Ada', author: entries.ada })).id;
    const set = await shipEntries(dev.blog, 'With Ada', 'post', [entries.withAda]);
    await pullAndShip(target.blog, environments.blogFromBlog, set);
    expect(
      (await target.blog.get<Entry>(`/api/admin/content/post/${entries.withAda}?locale=en`)).body,
    ).toMatchObject({ status: 'published', data: { title: 'With Ada', author: entries.ada } });
    const delivered = answerOf<{ data: { author: { name: string } | null } }>(
      await target.blog.get(`/api/content/posts/${entries.withAda}?populate=author`),
      200,
      'delivered post',
    );
    expect(delivered.data.author?.name).toBe('Ada');
  });

  it('says in the dry run when a linked home entry is missing on the target', async () => {
    entries.bob = (await createEntry(dev.home, 'author', { name: 'Bob' })).id;
    sets.bob = await shipEntries(dev.home, 'Bob', 'author', [entries.bob]);
    entries.withBob = (await createEntry(dev.blog, 'post', { title: 'With Bob', author: entries.bob })).id;
    sets.withBob = await shipEntries(dev.blog, 'With Bob', 'post', [entries.withBob]);

    const plan = await dryRun(target.blog, environments.blogFromBlog, sets.withBob);
    expect(plan.ok).toBe(false);
    expect(plan.entries).toEqual([
      expect.objectContaining({ entryId: entries.withBob, status: 'conflict', reason: 'missingTarget' }),
    ]);
    expect(plan.entries[0]?.detail).toContain(
      'shared entries are linked from their home workspace on this instance; pull the home workspace’s change set first',
    );
  });

  it('refuses each item of a set that carries entries of a type homed in another workspace of the target', async () => {
    const plan = await dryRun(target.blog, environments.blogFromHome, sets.bob);
    expect(plan.ok).toBe(false);
    expect(plan.entries).toEqual([
      expect.objectContaining({
        entryId: entries.bob,
        status: 'conflict',
        reason: 'homeElsewhere',
        detail: 'Shared entries are edited in their home workspace',
      }),
    ]);
    const refused = await pull(target.blog, environments.blogFromHome, sets.bob);
    expect(refused.status).toBe('refused');
    expect(refused.changeSetId).toBeNull();
    expect((await target.home.get(`/api/admin/content/author/${entries.bob}`)).status).toBe(404);
  });

  it('ships the blog set once the home has the linked entry', async () => {
    await pullAndShip(target.home, environments.homeFromHome, sets.bob);
    await pullAndShip(target.blog, environments.blogFromBlog, sets.withBob);
    const delivered = answerOf<{ data: { author: { name: string } | null } }>(
      await target.blog.get(`/api/content/posts/${entries.withBob}?populate=author`),
      200,
      'delivered post',
    );
    expect(delivered.data.author?.name).toBe('Bob');
  });
  it('lets a pulled post add a link to a home entry only while that entry is published, and keeps links it already has', async () => {
    // Plan shared-content D8, as a draft write: a new link needs the home entry published; a stored one stays.
    // Environments with their own upstream token: the upstream limits bundle downloads per token.
    const upstream = instances.get('dev');
    const token = await createRoleToken(upstream.database.db, 'owner');
    const environment = async (client: InstanceClient, upstreamSiteKey: string) =>
      answerOf<{ id: string }>(
        await client.post('/api/admin/environments', {
          name: `Dev ${upstreamSiteKey} again`,
          url: upstream.url,
          upstreamSiteKey,
          token,
          allowPrivateNetwork: true,
        }),
        201,
        'create environment',
      ).id;
    const own = {
      homeFromHome: await environment(target.home, upstream.workspaceKey),
      blogFromBlog: await environment(target.blog, 'blog'),
    };
    const unpublish = async (id: string) =>
      answerOf(
        await target.home.post(`/api/admin/content/author/${id}/unpublish`, {}),
        200,
        `unpublish ${id}`,
      );
    const cy = (await createEntry(dev.home, 'author', { name: 'Cy' })).id;
    await pullAndShip(target.home, own.homeFromHome, await shipEntries(dev.home, 'Cy', 'author', [cy]));
    await unpublish(cy);
    const withCy = (await createEntry(dev.blog, 'post', { title: 'With Cy', author: cy })).id;
    const withCySet = await shipEntries(dev.blog, 'With Cy', 'post', [withCy]);
    const plan = await dryRun(target.blog, own.blogFromBlog, withCySet);
    expect(plan.entries).toEqual([
      expect.objectContaining({ entryId: withCy, status: 'conflict', reason: 'missingTarget' }),
    ]);
    expect((await pull(target.blog, own.blogFromBlog, withCySet)).status).toBe('refused');

    // The ship agrees: pulled while Cy was published, shipped after the home took it offline. Cy is edited
    // upstream so the home's set carries it (an unchanged entry is not in a bundle); the home overwrites its
    // own unpublish.
    answerOf(
      await dev.home.put(`/api/admin/content/author/${cy}`, {
        locale: 'en',
        expectedVersion: (await dev.home.get<Entry>(`/api/admin/content/author/${cy}?locale=en`)).body
          .version,
        data: { name: 'Cy, again' },
      }),
      200,
      'edit cy',
    );
    const cyAgain = await shipEntries(dev.home, 'Cy again', 'author', [cy]);
    const homePlan = answerOf<{ entries: Array<{ entryId: string; targetPin: string }> }>(
      await target.home.post(`/api/admin/environments/${own.homeFromHome}/dry-run`, {
        changeSetId: cyAgain,
      }),
      200,
      'dry run cy again',
    );
    const overwrite = [{ entryId: cy, locale: 'en', targetPin: homePlan.entries[0]?.targetPin }];
    const started = answerOf<Promotion>(
      await target.home.post('/api/admin/promotions', {
        environmentId: own.homeFromHome,
        changeSetId: cyAgain,
        overwrite,
      }),
      202,
      'pull cy again',
    );
    const cyPulled = await waitFor(
      async () => {
        const promotion = answerOf<Promotion>(
          await target.home.get(`/api/admin/promotions/${started.id}`),
          200,
          'get promotion',
        );
        return promotion.status === 'done' ? promotion : undefined;
      },
      { timeoutMs: 60_000, description: 'the home pull' },
    );
    await ship(target.home, cyPulled.changeSetId as string);
    const pulled = await pull(target.blog, own.blogFromBlog, withCySet);
    expect(pulled).toMatchObject({ status: 'done', error: null });
    await unpublish(cy);
    const answer = await target.blog.post(`/api/admin/change-sets/${pulled.changeSetId as string}/ship`, {
      expectedVersion: (await getSet(target.blog, pulled.changeSetId as string)).version,
      acknowledgeBreaking: true,
      acknowledgeDestructive: true,
    });
    const failed = await waitFor(
      async () => {
        const set = await getSet(target.blog, pulled.changeSetId as string);
        return set.status === 'failed' ? set : undefined;
      },
      { timeoutMs: 60_000, description: 'the ship to fail' },
    );
    expect(answer.status).toBe(200);
    expect(JSON.stringify(failed.error)).toContain('CONTENT_INVALID');

    // A link the post already holds stays valid when the home takes its entry offline.
    await unpublish(entries.bob);
    answerOf(
      await dev.blog.put(`/api/admin/content/post/${entries.withBob}`, {
        locale: 'en',
        expectedVersion: (await dev.blog.get<Entry>(`/api/admin/content/post/${entries.withBob}?locale=en`))
          .body.version,
        data: { title: 'With Bob, edited', author: entries.bob },
      }),
      200,
      'edit with bob',
    );
    await pullAndShip(
      target.blog,
      own.blogFromBlog,
      await shipEntries(dev.blog, 'With Bob, edited', 'post', [entries.withBob]),
    );
  });
});
