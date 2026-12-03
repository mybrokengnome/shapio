import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startInstances, type InstanceClient, type TestInstances } from './helpers/instances.js';
import { buildUploadForm, createPng, type MediaAssetBody, type UploadGrantBody } from './helpers/media.js';
import { createRoleToken } from './helpers/schemaAdmin.js';
import { waitFor } from './helpers/waitFor.js';

/**
 * Pulling change sets between two real instances (plan promotion §10): `dev` ships sets through its own flow
 * and `target` pulls each one from dev's export routes, ships it, and ends up with the same schema, entries
 * and media under the same IDs. One set carries everything at once: a new model, a field added to an existing
 * model together with a conversion of stored values, a new entry, an updated entry, an unpublish and a media
 * asset. (One upstream set cannot publish entries of a model it creates: the upstream's entries need the model
 * active first. The target side of that case is covered with a hand-built bundle in promotionPull.int.test.ts.)
 */
type ChangeSet = { id: string; status: string; version: number; error: unknown };
type Promotion = { id: string; status: string; changeSetId: string | null; error: unknown };
type Plan = {
  ok: boolean;
  definitions: Array<{
    id: string;
    action: string;
    reason: string | null;
    dependency: boolean;
    targetPin: string;
    olderClientsEffects: unknown[];
  }>;
  entries: Array<{ entryId: string; action: string; status: string; title: string | null }>;
  media: { files: Array<{ assetId: string }> };
  acknowledgements: { breaking: boolean; destructive: boolean };
  olderClients: { versions: unknown[] };
};
type Entry = { id: string; version: number; status: string; data: Record<string, unknown> };

const answerOf = <T>(answer: { status: number; body: unknown }, status: number, what: string): T => {
  if (answer.status !== status) {
    throw new Error(`${what}: expected ${status}, got ${answer.status} ${JSON.stringify(answer.body)}`);
  }
  return answer.body as T;
};

const getSet = async (client: InstanceClient, id: string) =>
  answerOf<ChangeSet>(await client.get(`/api/admin/change-sets/${id}`), 200, `get set ${id}`);

/** Ships a set (acknowledging breaking changes) and waits until the instance's own worker finished it. */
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

const draftDefinition = async (
  client: InstanceClient,
  setId: string,
  definition: Record<string, unknown> & { id: string },
  baseVersion: number | null,
) =>
  answerOf(
    await client.put(`/api/admin/change-sets/${setId}/schema/${definition.id}`, {
      category: 'model',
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
) =>
  answerOf(
    await client.post(`/api/admin/change-sets/${setId}/items`, { modelKey, entryId, locale: 'en', action }),
    200,
    `add ${action} of ${entryId}`,
  );

const createEntry = async (client: InstanceClient, modelKey: string, data: Record<string, unknown>) =>
  answerOf<Entry>(
    await client.post(`/api/admin/content/${modelKey}`, { locale: 'en', data }),
    201,
    `create ${modelKey}`,
  );

const getEntry = (client: InstanceClient, modelKey: string, id: string) =>
  client.get<Entry>(`/api/admin/content/${modelKey}/${id}?locale=en`);

const getModel = async (client: InstanceClient, id: string) =>
  answerOf<{ version: number; definition: { id: string; fields: Array<Record<string, unknown>> } }>(
    await client.get(`/api/admin/models/${id}`),
    200,
    `model ${id}`,
  );

/** Uploads a file through the grant flow over HTTP and waits until the instance processed it. */
const uploadImage = async (client: InstanceClient) => {
  const file = await createPng(24, 12);
  const grant = answerOf<UploadGrantBody>(
    await client.post('/api/admin/media/uploads', {
      filename: 'cover.png',
      mimeType: 'image/png',
      sizeBytes: file.length,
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

describe('pulling change sets from a real upstream instance', { timeout: 240_000 }, () => {
  let instances: TestInstances;
  let dev: InstanceClient;
  let target: InstanceClient;
  let environmentId: string;
  const ids = { article: randomUUID(), page: randomUUID(), tag: randomUUID() };
  const entries = {} as Record<'kept' | 'removed' | 'page', Entry>;
  let imageId: string;

  /** Dry run, pull, wait for the pull, then ship the arrived set on the target. */
  const pullAndShip = async (upstreamSetId: string, through = environmentId) => {
    const plan = answerOf<Plan>(
      await target.post(`/api/admin/environments/${through}/dry-run`, { changeSetId: upstreamSetId }),
      200,
      'dry run',
    );
    expect(plan.ok).toBe(true);
    const started = answerOf<Promotion>(
      await target.post('/api/admin/promotions', { environmentId: through, changeSetId: upstreamSetId }),
      202,
      'pull',
    );
    const done = await waitFor(
      async () => {
        const promotion = answerOf<Promotion>(
          await target.get(`/api/admin/promotions/${started.id}`),
          200,
          'get promotion',
        );
        return ['done', 'failed', 'refused', 'canceled'].includes(promotion.status) ? promotion : undefined;
      },
      { timeoutMs: 60_000, description: `pull ${started.id} to end` },
    );
    expect(done).toMatchObject({ status: 'done', error: null });
    await ship(target, done.changeSetId as string);
    return { plan, arrived: done.changeSetId as string };
  };

  beforeAll(async () => {
    instances = await startInstances([{ name: 'dev' }, { name: 'target' }], {
      env: { OUTBOUND_PRIVATE_NETWORK_ALLOWLIST: '127.0.0.1/32' },
    });
    dev = instances.get('dev').client;
    target = instances.get('target').client;
    const upstream = instances.get('dev');
    environmentId = answerOf<{ id: string }>(
      await target.post('/api/admin/environments', {
        name: 'Dev',
        url: upstream.url,
        upstreamSiteKey: upstream.workspaceKey,
        token: upstream.token,
        allowPrivateNetwork: true,
      }),
      201,
      'create environment',
    ).id;

    // Both instances start with the same two models and two published articles, pulled like everything else.
    const models = await createSet(dev, 'Models');
    await draftDefinition(
      dev,
      models,
      {
        id: ids.article,
        kind: 'collection',
        apiKey: 'article',
        label: 'Article',
        fields: [
          { apiKey: 'title', label: 'Title', type: 'string', required: true },
          { apiKey: 'body', label: 'Body', type: 'string' },
        ],
      },
      null,
    );
    await draftDefinition(
      dev,
      models,
      {
        id: ids.page,
        kind: 'collection',
        apiKey: 'page',
        label: 'Page',
        fields: [
          { apiKey: 'title', label: 'Title', type: 'string', required: true },
          { apiKey: 'image', label: 'Image', type: 'media', settings: { allowedKinds: ['image'] } },
        ],
      },
      null,
    );
    await ship(dev, models);
    await pullAndShip(models);

    entries.kept = await createEntry(dev, 'article', { title: 'Kept', body: 'Kept body' });
    entries.removed = await createEntry(dev, 'article', { title: 'Removed', body: 'Removed body' });
    const articles = await createSet(dev, 'Articles');
    await addItem(dev, articles, 'article', entries.kept.id);
    await addItem(dev, articles, 'article', entries.removed.id);
    await ship(dev, articles);
    await pullAndShip(articles);
  });

  afterAll(async () => {
    await instances?.teardown();
  });

  it('reaches the upstream and passes every check', async () => {
    const result = answerOf<{ checks: Array<{ name: string; ok: boolean; level: string }> }>(
      await target.post(`/api/admin/environments/${environmentId}/test`),
      200,
      'test environment',
    );
    // The owner token can do more than export: a warning, not an error.
    expect(result.checks.filter((check) => !check.ok && check.level === 'error')).toEqual([]);
    expect(result.checks.map((check) => check.name)).toEqual(
      expect.arrayContaining(['reach', 'version', 'workspace']),
    );
    expect((await getEntry(target, 'article', entries.kept.id)).body).toMatchObject({
      status: 'published',
      data: { title: 'Kept' },
    });
  });

  it('pulls and ships one set with schema, a conversion, new and changed entries, an unpublish and media', async () => {
    const article = await getModel(dev, ids.article);
    const image = await uploadImage(dev);
    imageId = image.id;
    const page = await createEntry(dev, 'page', { title: 'Home', image: image.id });
    entries.page = page;
    const fresh = await createEntry(dev, 'article', { title: 'Fresh', body: 'Fresh body' });
    answerOf(
      await dev.put(`/api/admin/content/article/${entries.kept.id}`, {
        locale: 'en',
        expectedVersion: (await getEntry(dev, 'article', entries.kept.id)).body.version,
        data: { title: 'Kept, edited', body: 'Kept body' },
      }),
      200,
      'edit kept',
    );

    const set = await createSet(dev, 'Launch');
    // A new model, and on `article` a new field plus a body that turns into rich text (stored values convert).
    await draftDefinition(
      dev,
      set,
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
      dev,
      set,
      {
        ...article.definition,
        fields: [
          ...article.definition.fields.map((field) =>
            field.apiKey === 'body' ? { ...field, type: 'richtext', settings: {}, editor: undefined } : field,
          ),
          { apiKey: 'summary', label: 'Summary', type: 'string' },
        ],
      },
      article.version,
    );
    await addItem(dev, set, 'page', page.id);
    await addItem(dev, set, 'article', fresh.id);
    await addItem(dev, set, 'article', entries.kept.id);
    await addItem(dev, set, 'article', entries.removed.id, 'unpublish');
    await ship(dev, set);

    const { plan } = await pullAndShip(set);
    expect(plan.definitions.map((item) => [item.id, item.action]).sort()).toEqual(
      [
        [ids.article, 'update'],
        [ids.tag, 'create'],
      ].sort(),
    );
    expect(plan.acknowledgements.breaking).toBe(true);
    expect(
      plan.definitions.find((item) => item.id === ids.article)?.olderClientsEffects.length,
    ).toBeGreaterThan(0);
    expect(Array.isArray(plan.olderClients.versions)).toBe(true);
    expect(plan.media.files.map((file) => file.assetId)).toEqual([image.id]);
    expect(
      Object.fromEntries(plan.entries.map((item) => [item.entryId, `${item.action}:${item.status}`])),
    ).toEqual({
      [page.id]: 'publish:added',
      [fresh.id]: 'publish:added',
      [entries.kept.id]: 'publish:updated',
      [entries.removed.id]: 'unpublish:updated',
    });

    // Schema: the new model and the new field are live on the target, and the body is rich text.
    expect((await getModel(target, ids.tag)).definition.id).toBe(ids.tag);
    const targetArticle = await getModel(target, ids.article);
    expect(targetArticle.definition.fields.map((field) => [field.apiKey, field.type])).toEqual([
      ['title', 'string'],
      ['body', 'richtext'],
      ['summary', 'string'],
    ]);
    // Entries: new ones created under the same IDs, the edited one updated (its body converted), one offline.
    expect((await getEntry(target, 'page', page.id)).body).toMatchObject({
      status: 'published',
      data: { title: 'Home', image: { id: image.id } },
    });
    expect((await getEntry(target, 'article', fresh.id)).body).toMatchObject({
      status: 'published',
      data: { title: 'Fresh' },
    });
    const kept = (await getEntry(target, 'article', entries.kept.id)).body;
    expect(kept).toMatchObject({ status: 'published', data: { title: 'Kept, edited' } });
    expect(kept.data.body).toMatchObject({ format: 'shapio-richtext' });
    expect((await getEntry(target, 'article', entries.removed.id)).body.status).not.toBe('published');
    // Media: the asset row and its file arrived.
    expect(
      answerOf<{ id: string }>(await target.get(`/api/admin/media/assets/${image.id}`), 200, 'media').id,
    ).toBe(image.id);
  });

  it('pulls a second set on top, and refuses one it already holds', async () => {
    const current = (await getEntry(dev, 'page', entries.page.id)).body;
    answerOf(
      await dev.put(`/api/admin/content/page/${current.id}`, {
        locale: 'en',
        expectedVersion: current.version,
        data: { title: 'Home, again', image: imageId },
      }),
      200,
      'edit page',
    );
    const set = await createSet(dev, 'Follow-up');
    await addItem(dev, set, 'page', current.id);
    await ship(dev, set);

    const { plan, arrived } = await pullAndShip(set);
    expect(plan.entries.map((item) => item.status)).toEqual(['updated']);
    expect(plan.entries[0]).toMatchObject({ title: 'Home, again' });
    // The arrived set names where it came from: the upstream set, through the environment named here.
    const shipped = answerOf<{ promotedFrom: unknown }>(
      await target.get(`/api/admin/change-sets/${arrived}`),
      200,
      'get arrived set',
    );
    expect(shipped.promotedFrom).toMatchObject({
      origin: { environmentName: 'Dev', changeSetId: set, title: 'Follow-up' },
      via: [],
    });
    expect((await getEntry(target, 'page', current.id)).body).toMatchObject({
      data: { title: 'Home, again' },
    });

    const again = await target.post('/api/admin/promotions', { environmentId, changeSetId: set });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: { code: 'PROMOTION_ALREADY_PULLED' } });
  });
  it('pulls an entry again after a field it held was removed, inside a component too, without a false conflict', async () => {
    // Correctness review (second pass, 1): the target cuts a removed field's value when it ships a pulled entry
    // while the upstream's revisions keep it; both sides hash only the fields the schema has. Pulled through an
    // environment with its own token: the upstream limits bundle downloads per token.
    const upstream = instances.get('dev');
    const own = answerOf<{ id: string }>(
      await target.post('/api/admin/environments', {
        name: 'Dev, removed fields',
        url: upstream.url,
        upstreamSiteKey: upstream.workspaceKey,
        token: await createRoleToken(upstream.database.db, 'owner'),
        allowPrivateNetwork: true,
      }),
      201,
      'create environment',
    ).id;
    const memoId = randomUUID();
    const noteId = randomUUID();
    const putDefinition = (setId: string, category: string, definition: object, baseVersion: number | null) =>
      dev.put(`/api/admin/change-sets/${setId}/schema/${(definition as { id: string }).id}`, {
        category,
        definition,
        baseVersion,
      });
    const memo = (fields: object[]) => ({
      id: memoId,
      kind: 'component',
      apiKey: 'memo',
      label: 'Memo',
      fields,
    });
    const note = (fields: object[]) => ({
      id: noteId,
      kind: 'collection',
      apiKey: 'note',
      label: 'Note',
      fields,
    });
    const memoField = { apiKey: 'memo', label: 'Memo', type: 'component', settings: { component: memoId } };
    const title = { apiKey: 'title', label: 'Title', type: 'string', required: true };
    const text = { apiKey: 'text', label: 'Text', type: 'string' };
    const old = { apiKey: 'old', label: 'Old', type: 'string' };

    const models = await createSet(dev, 'Notes');
    answerOf(await putDefinition(models, 'component', memo([text, old]), null), 200, 'draft memo');
    answerOf(await putDefinition(models, 'model', note([title, old, memoField]), null), 200, 'draft note');
    await ship(dev, models);
    await pullAndShip(models, own);

    const entry = await createEntry(dev, 'note', {
      title: 'A',
      old: 'legacy',
      memo: { text: 'inner', old: 'inner legacy' },
    });
    const first = await createSet(dev, 'Note A');
    await addItem(dev, first, 'note', entry.id);
    await ship(dev, first);
    await pullAndShip(first, own);

    // Step 1: the field goes, on the model and inside the component.
    const removal = await createSet(dev, 'Remove old');
    const fieldsOf = async (path: string) =>
      answerOf<{ version: number; definition: { fields: Array<Record<string, unknown>> } }>(
        await dev.get(path),
        200,
        path,
      );
    const noteNow = await fieldsOf(`/api/admin/models/${noteId}`);
    const memoNow = await fieldsOf(`/api/admin/components/${memoId}`);
    const keep = (fields: Array<Record<string, unknown>>) => fields.filter((field) => field.apiKey !== 'old');
    answerOf(
      await putDefinition(removal, 'component', memo(keep(memoNow.definition.fields)), memoNow.version),
      200,
      'remove old from memo',
    );
    answerOf(
      await putDefinition(removal, 'model', note(keep(noteNow.definition.fields)), noteNow.version),
      200,
      'remove old from note',
    );
    await ship(dev, removal);
    await pullAndShip(removal, own);

    // Steps 2 and 3: the entry is edited upstream and pulled twice; the second pull used to be refused.
    for (const [round, words] of [
      [1, 'second'],
      [2, 'third'],
    ] as const) {
      answerOf(
        await dev.put(`/api/admin/content/note/${entry.id}`, {
          locale: 'en',
          expectedVersion: (await getEntry(dev, 'note', entry.id)).body.version,
          data: { title: `A, ${words}`, memo: { text: `inner, ${words}` } },
        }),
        200,
        `edit A (${round})`,
      );
      const edit = await createSet(dev, `Edit A ${round}`);
      await addItem(dev, edit, 'note', entry.id);
      await ship(dev, edit);
      const { plan } = await pullAndShip(edit, own);
      expect(plan.entries).toEqual([expect.objectContaining({ entryId: entry.id, status: 'updated' })]);
    }
    expect((await getEntry(target, 'note', entry.id)).body).toMatchObject({
      status: 'published',
      data: { title: 'A, third', memo: { text: 'inner, third' } },
    });
  });

  describe('a model created live on the upstream, outside any change set', () => {
    let modelId: string;
    let entryId: string;

    /** Starts a pull and waits until it ends. */
    const pullOnce = async (changeSetId: string, overwrite?: unknown) => {
      const started = answerOf<Promotion>(
        await target.post('/api/admin/promotions', {
          environmentId,
          changeSetId,
          ...(overwrite ? { overwrite } : {}),
        }),
        202,
        'pull',
      );
      return waitFor(
        async () => {
          const promotion = answerOf<Promotion>(
            await target.get(`/api/admin/promotions/${started.id}`),
            200,
            'get promotion',
          );
          return ['done', 'failed', 'refused', 'canceled'].includes(promotion.status) ? promotion : undefined;
        },
        { timeoutMs: 60_000, description: `pull ${started.id} to end` },
      );
    };

    it('arrives with the set that publishes its entries: the target creates it and ships both in one go', async () => {
      modelId = answerOf<{ definitionId: string }>(
        await dev.post('/api/admin/models', {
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
      entryId = (await createEntry(dev, 'event', { name: 'Launch party' })).id;
      const set = await createSet(dev, 'Events');
      await addItem(dev, set, 'event', entryId);
      await ship(dev, set);

      const { plan } = await pullAndShip(set);
      expect(plan.definitions).toEqual([
        expect.objectContaining({ id: modelId, action: 'create', dependency: true }),
      ]);
      expect((await getModel(target, modelId)).definition.id).toBe(modelId);
      expect((await getEntry(target, 'event', entryId)).body).toMatchObject({
        status: 'published',
        data: { name: 'Launch party' },
      });
    });

    it('refuses a model that differs on the target, then takes the upstream version when asked', async () => {
      // The target renames the model's label live; the upstream adds a field live and fills it.
      const here = await getModel(target, modelId);
      answerOf(
        await target.put(`/api/admin/models/${modelId}`, {
          definition: { ...here.definition, label: 'Events here' },
          expectedVersion: here.version,
        }),
        200,
        'relabel on target',
      );
      const there = await getModel(dev, modelId);
      answerOf(
        await dev.put(`/api/admin/models/${modelId}`, {
          definition: {
            ...there.definition,
            fields: [...there.definition.fields, { apiKey: 'venue', label: 'Venue', type: 'string' }],
          },
          expectedVersion: there.version,
        }),
        200,
        'add a field on dev',
      );
      const current = (await getEntry(dev, 'event', entryId)).body;
      answerOf(
        await dev.put(`/api/admin/content/event/${entryId}`, {
          locale: 'en',
          expectedVersion: current.version,
          data: { name: 'Launch party', venue: 'Rooftop' },
        }),
        200,
        'edit event',
      );
      const set = await createSet(dev, 'Venue');
      await addItem(dev, set, 'event', entryId);
      await ship(dev, set);

      const plan = answerOf<Plan>(
        await target.post(`/api/admin/environments/${environmentId}/dry-run`, { changeSetId: set }),
        200,
        'dry run',
      );
      expect(plan.ok).toBe(false);
      const differs = plan.definitions.find((item) => item.id === modelId);
      expect(differs).toMatchObject({ action: 'conflict', reason: 'definitionDiffers', dependency: true });
      // Without the choice nothing is pulled and the target's schema stays as it is.
      expect(await pullOnce(set)).toMatchObject({ status: 'refused', changeSetId: null });
      expect((await getModel(target, modelId)).definition).toMatchObject({ label: 'Events here' });

      const overwrite = [{ definitionId: modelId, targetPin: differs?.targetPin }];
      const chosen = answerOf<Plan>(
        await target.post(`/api/admin/environments/${environmentId}/dry-run`, {
          changeSetId: set,
          overwrite,
        }),
        200,
        'dry run with the upstream version',
      );
      expect(chosen.ok).toBe(true);
      expect(chosen.definitions.find((item) => item.id === modelId)).toMatchObject({
        action: 'update',
        overwrite: true,
      });
      const pulled = await pullOnce(set, overwrite);
      expect(pulled).toMatchObject({ status: 'done', error: null });
      await ship(target, pulled.changeSetId as string);
      const updated = await getModel(target, modelId);
      expect(updated.definition).toMatchObject({ label: 'Event' });
      expect(updated.definition.fields.map((field) => field.apiKey)).toEqual(['name', 'venue']);
      expect((await getEntry(target, 'event', entryId)).body).toMatchObject({
        status: 'published',
        data: { name: 'Launch party', venue: 'Rooftop' },
      });
    });
  });
});
