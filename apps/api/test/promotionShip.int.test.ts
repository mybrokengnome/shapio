import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PUBLISHING_JOBS } from '../src/constants/publishing.js';
import { PRIMARY_SITE_ID } from '../src/constants/sites.js';
import { resolveModelById } from '../src/content/model.js';
import type { PromotionItem } from '../src/content/promotion/format.js';
import { promotionContentHash } from '../src/content/promotion/hash.js';
import type { ContentData } from '../src/db/contentData.js';
import type { Worker } from '../src/jobs/worker.js';
import { insertPromotionItems, type NewPromotionItem } from '../src/repositories/changeSetItems.js';
import { loadSnapshot } from '../src/schema/loadSnapshot.js';
import { evaluateEntry, sweepPage } from '../src/services/contentHealth.js';
import {
  createDefinition,
  createDeliveryToken,
  expectStatus,
  fieldIdOf,
  type EntryBody,
  type ModelBody,
} from './helpers/content.js';
import type { TestApp } from './helpers/createTestApp.js';
import { createPublishingTestApp, createPublishingWorker, drainJobs } from './helpers/publishing.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { useTestDatabase } from './helpers/testDatabase.js';

/**
 * Shipping a pulled change set (plan promotion §5): its items carry their data and the state they expect, and
 * the ship checks that state (item IDs aside), writes this workspace's own revisions, moves clean drafts along,
 * and refuses a moved target. The pull itself is covered elsewhere; the items are written here directly.
 */
type ChangeSet = {
  id: string;
  status: string;
  version: number;
  shippedSnapshot: number | null;
  error: { code: string; message: string; itemId: string | null } | null;
  items: Array<{ entryId?: string; newEntry?: boolean; title?: string | null }>;
};

type ReviewEntry = {
  itemId: string;
  pulled: boolean;
  entryId: string;
  title: string | null;
  action: string;
  draftVersion: number | null;
  liveState: string;
  fields: Array<{ apiKey: string; before: unknown; after: unknown }>;
  issues: unknown[];
};

describe('shipping a pulled change set', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let admin: SchemaClient;
  let worker: Worker;
  let deliveryToken: string;
  let post: ModelBody;
  let article: ModelBody;
  let link: ModelBody;
  const pulledBy = { type: 'admin' as const, id: randomUUID() };

  const db = () => database.current.db;
  const id = (model: ModelBody, apiKey: string) => fieldIdOf(model, apiKey);
  /** A post in storage form (field IDs), with its links. */
  const postData = (title: string, links: Array<{ text: string; itemId?: string }> = []): ContentData => ({
    [id(post, 'title')]: title,
    [id(post, 'links')]: links.map((entry) => ({
      ...(entry.itemId ? { __id: entry.itemId } : {}),
      [id(link, 'text')]: entry.text,
    })),
  });
  const hashOf = async (model: ModelBody, data: ContentData) => {
    const resolved = resolveModelById(
      (await loadSnapshot(db())).forSite(PRIMARY_SITE_ID),
      model.definition.id,
    );
    if (!resolved) {
      throw new Error(`Model ${model.definition.apiKey} is not active`);
    }
    return promotionContentHash(data, resolved);
  };
  const promotion = (
    data: ContentData | null,
    expectedHash: string | null,
    overwrite?: string | null,
  ): PromotionItem => ({
    data,
    expectedHash,
    ...(overwrite !== undefined ? { overwrite: { targetHash: overwrite } } : {}),
    source: { revisionId: randomUUID(), createdAt: new Date().toISOString() },
    pulledBy,
  });

  const createPost = async (title: string, links: Array<{ text: string }> = []) =>
    expectStatus(
      await admin.post('/api/admin/content/post', { data: { title, links } }),
      201,
    ).json<EntryBody>();
  const getEntry = async (modelKey: string, entryId: string) =>
    expectStatus(await admin.get(`/api/admin/content/${modelKey}/${entryId}`), 200).json<EntryBody>();
  const publish = async (modelKey: string, entryId: string) =>
    expectStatus(await admin.post(`/api/admin/content/${modelKey}/${entryId}/publish`, {}), 200);
  const editDraft = async (modelKey: string, entryId: string, data: Record<string, unknown>) => {
    const current = await getEntry(modelKey, entryId);
    expectStatus(
      await admin.put(`/api/admin/content/${modelKey}/${entryId}`, {
        expectedVersion: current.version,
        data,
      }),
      200,
    );
  };
  const headOf = (entryId: string, state: 'draft' | 'published') =>
    db()
      .selectFrom('entry_heads')
      .selectAll()
      .where('entry_id', '=', entryId)
      .where('state', '=', state)
      .executeTakeFirst();
  const publishedData = async (entryId: string) => {
    const head = await headOf(entryId, 'published');
    if (!head) {
      throw new Error(`Entry ${entryId} is not published`);
    }
    return head.data;
  };
  /** An `entries` row with no heads (its only locale removed, or a row written outside the write path). */
  const bareEntry = async (model: ModelBody) => {
    const entryId = randomUUID();
    await db()
      .insertInto('entries')
      .values({ id: entryId, site_id: PRIMARY_SITE_ID, model_id: model.definition.id })
      .execute();
    return entryId;
  };
  const deliver = (path: string) =>
    testApp.app.inject({
      method: 'GET',
      url: `/api/content/${path}`,
      headers: { authorization: `Bearer ${deliveryToken}` },
    });

  const getSet = async (setId: string) =>
    expectStatus(await admin.get(`/api/admin/change-sets/${setId}`), 200).json<ChangeSet>();
  const pulledSet = async (title: string, items: NewPromotionItem[]) => {
    const set = expectStatus(await admin.post('/api/admin/change-sets', { title }), 201).json<ChangeSet>();
    await insertPromotionItems(set.id, items, db());
    return set.id;
  };
  const postItem = (
    entryId: string,
    item: PromotionItem,
    action: 'publish' | 'unpublish' = 'publish',
  ): NewPromotionItem => ({ entryId, modelId: post.definition.id, locale: 'en', action, promotion: item });
  /** A pulled item for an entry new to this workspace: no `entry_id`, the ship creates the entry. */
  const newItem = (
    entryId: string,
    item: PromotionItem,
    modelId: string = post.definition.id,
    locale = 'en',
  ): NewPromotionItem => ({
    entryId: null,
    modelId,
    locale,
    action: 'publish',
    promotion: { ...item, newEntryId: entryId },
  });
  const ship = async (setId: string) =>
    admin.post(`/api/admin/change-sets/${setId}/ship`, {
      expectedVersion: (await getSet(setId)).version,
      acknowledgeBreaking: true,
      acknowledgeDestructive: true,
    });
  const shipOk = async (setId: string) => {
    expectStatus(await ship(setId), 200);
    const shipped = await getSet(setId);
    expect(shipped).toMatchObject({ status: 'shipped', error: null });
    return shipped;
  };
  /** A moved target refuses the ship (409, every failing item listed): the set stays open, nothing goes live. */
  const expectTargetMoved = async (setId: string, entryIds: string[]) => {
    const response = await ship(setId);
    expect(response.statusCode).toBe(409);
    const { error } = response.json<{
      error: { code: string; details: { cause: { items: Array<{ entryId: string }> } } };
    }>();
    expect(error.code).toBe('PROMOTION_TARGET_MOVED');
    expect(error.details.cause.items.map((item) => item.entryId).sort()).toEqual([...entryIds].sort());
    expect(await getSet(setId)).toMatchObject({ status: 'open', error: null });
  };
  const timelineKinds = async (setId: string) =>
    expectStatus(await admin.get(`/api/admin/change-sets/${setId}/timeline`), 200)
      .json<{ items: Array<{ kind: string }> }>()
      .items.map((event) => event.kind);

  beforeAll(async () => {
    testApp = await createPublishingTestApp(database.current);
    admin = schemaClient(testApp.app, await createRoleToken(db()));
    worker = createPublishingWorker({ db: db(), app: testApp.app });
    link = await createDefinition(
      admin,
      {
        kind: 'component',
        apiKey: 'link',
        label: 'Link',
        fields: [{ apiKey: 'text', label: 'Text', type: 'string' }],
      },
      'components',
    );
    post = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'post',
      label: 'Post',
      localized: true,
      fields: [
        { apiKey: 'title', label: 'Title', type: 'string', localized: true, required: true },
        {
          apiKey: 'links',
          label: 'Links',
          type: 'component',
          localized: true,
          settings: { component: link.definition.id, repeatable: true },
        },
      ],
    });
    article = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'article',
      label: 'Article',
      fields: [
        { apiKey: 'title', label: 'Title', type: 'string', required: true },
        { apiKey: 'body', label: 'Body', type: 'text' },
      ],
    });
    deliveryToken = await createDeliveryToken(db(), [
      { modelId: post.definition.id },
      { modelId: article.definition.id },
    ]);
  });

  afterAll(async () => {
    await worker.stop(500);
    await testApp.app.close();
  });

  it('creates an entry new to this workspace at ship and publishes it, authored by who pulled it', async () => {
    const entryId = randomUUID();
    const data = postData('Arrived', [{ text: 'Kept', itemId: 'upstreamid01' }, { text: 'Legacy' }]);
    const setId = await pulledSet('New entry', [newItem(entryId, promotion(data, null))]);
    // Until the ship, there is no entry: the item names it and shows what it publishes.
    expect(await db().selectFrom('entries').select('id').where('id', '=', entryId).execute()).toEqual([]);
    expect((await getSet(setId)).items[0]).toMatchObject({ entryId, newEntry: true, title: 'Arrived' });

    const review = expectStatus(await admin.get(`/api/admin/change-sets/${setId}/review`), 200).json<{
      entries: ReviewEntry[];
      checks: { blocking: unknown[] };
    }>();
    expect(review.checks.blocking).toEqual([]);
    expect(review.entries).toHaveLength(1);
    expect(review.entries[0]).toMatchObject({
      entryId,
      title: 'Arrived',
      action: 'publish',
      draftVersion: null,
      pulled: true,
      newEntry: true,
      liveState: 'missing',
      issues: [],
    });
    expect(review.entries[0]?.fields.find((field) => field.apiKey === 'title')).toMatchObject({
      before: null,
      after: 'Arrived',
    });

    const beforeShip = new Date(Date.now() - 1000);
    const shipped = await shipOk(setId);
    // The entry got this instance's creation time, and the item its entry.
    const created = await db()
      .selectFrom('entries')
      .select(['created_at', 'site_id'])
      .where('id', '=', entryId)
      .executeTakeFirstOrThrow();
    expect(created.site_id).toBe(PRIMARY_SITE_ID);
    expect(new Date(created.created_at).getTime()).toBeGreaterThanOrEqual(beforeShip.getTime());
    expect((await getSet(setId)).items[0]).toMatchObject({ entryId, newEntry: false });
    // The shipped review still says where the item came from, and the entry now exists (`entry_id` was filled
    // in the transaction that created it): no longer new, in the review and the set's items alike.
    const shippedReview = expectStatus(await admin.get(`/api/admin/change-sets/${setId}/review`), 200).json<{
      entries: Array<ReviewEntry & { newEntry: boolean }>;
    }>();
    expect(shippedReview.entries[0]).toMatchObject({ entryId, pulled: true, newEntry: false });
    expect(
      await db()
        .selectFrom('change_set_items')
        .select('entry_id')
        .where('change_set_id', '=', setId)
        .execute(),
    ).toEqual([{ entry_id: entryId }]);
    const published = await headOf(entryId, 'published');
    const draft = await headOf(entryId, 'draft');
    expect(published?.locale).toBe('en');
    // The draft is the published revision: the entry reads "published".
    expect(draft?.revision_id).toBe(published?.revision_id);
    expect((await getEntry('post', entryId)).status).toBe('published');
    // Real item IDs keep their values; a legacy item stays without one (this workspace derives it).
    expect(published?.data[id(post, 'links')]).toEqual([
      { __id: 'upstreamid01', [id(link, 'text')]: 'Kept' },
      { [id(link, 'text')]: 'Legacy' },
    ]);
    const revision = await db()
      .selectFrom('content_revisions')
      .selectAll()
      .where('id', '=', published?.revision_id ?? '')
      .executeTakeFirstOrThrow();
    expect(revision).toMatchObject({
      reason: 'publish',
      author_type: 'admin',
      author_id: pulledBy.id,
      parent_revision_id: null,
    });
    const log = await db()
      .selectFrom('publication_log')
      .selectAll()
      .where('entry_id', '=', entryId)
      .executeTakeFirstOrThrow();
    expect(Number(log.from_seq)).toBe(shipped.shippedSnapshot);
    const delivered = expectStatus(await deliver(`posts/${entryId}`), 200).json<{
      data: { title: string };
    }>();
    expect(delivered.data.title).toBe('Arrived');
  });

  it('writes a non-localized entry in its heads locale, or the default one for a new entry', async () => {
    const existing = expectStatus(
      await admin.post('/api/admin/content/article', { data: { title: 'Existing' } }),
      201,
    ).json<EntryBody>();
    const fresh = randomUUID();
    const item = (entryId: string, title: string): NewPromotionItem => ({
      entryId,
      modelId: article.definition.id,
      // A non-localized item's locale is the upstream's; this workspace writes its own.
      locale: 'upstream-only',
      action: 'publish',
      promotion: promotion({ [id(article, 'title')]: title }, null),
    });
    const freshItem = newItem(
      fresh,
      promotion({ [id(article, 'title')]: 'Fresh' }, null),
      article.definition.id,
      'upstream-only',
    );
    await shipOk(await pulledSet('Articles', [item(existing.id, 'Existing, pulled'), freshItem]));
    expect((await headOf(existing.id, 'published'))?.locale).toBe(existing.locale);
    expect((await headOf(fresh, 'published'))?.locale).toBe('en');
    // The existing draft was never published: it held other content than what was live (nothing), so it stays.
    expect(await getEntry('article', existing.id)).toMatchObject({
      status: 'modified',
      data: { title: 'Existing' },
    });
    expect(await getEntry('article', fresh)).toMatchObject({ status: 'published', data: { title: 'Fresh' } });
  });

  it('publishes over an unchanged target, comparing content without item IDs; a clean draft follows', async () => {
    const entry = await createPost('Before', [{ text: 'One' }]);
    await publish('post', entry.id);
    const before = await publishedData(entry.id);
    // The upstream holds the same content under other item IDs.
    const expected = await hashOf(post, postData('Before', [{ text: 'One', itemId: 'otherinstanc' }]));
    expect(expected).toBe(await hashOf(post, before));
    const setId = await pulledSet('Update', [
      postItem(entry.id, promotion(postData('After', [{ text: 'Two', itemId: 'upstreamid02' }]), expected)),
    ]);
    await shipOk(setId);

    const published = await headOf(entry.id, 'published');
    expect(published?.data[id(post, 'title')]).toBe('After');
    const revision = await db()
      .selectFrom('content_revisions')
      .selectAll()
      .where('id', '=', published?.revision_id ?? '')
      .executeTakeFirstOrThrow();
    expect(revision.parent_revision_id).toBe(entry.revisionId);
    const current = await getEntry('post', entry.id);
    expect(current).toMatchObject({ status: 'published', data: { title: 'After' } });
    expect((await headOf(entry.id, 'draft'))?.revision_id).toBe(published?.revision_id);
    expect(await timelineKinds(setId)).not.toContain('item.draftKept');
  });

  it('keeps a dirty draft and says so on the set and the entry', async () => {
    const entry = await createPost('Live');
    await publish('post', entry.id);
    const expected = await hashOf(post, await publishedData(entry.id));
    await editDraft('post', entry.id, { title: 'Work in progress' });
    const setId = await pulledSet('Dirty draft', [
      postItem(entry.id, promotion(postData('Pulled'), expected)),
    ]);
    await shipOk(setId);

    expect((await publishedData(entry.id))[id(post, 'title')]).toBe('Pulled');
    expect(await getEntry('post', entry.id)).toMatchObject({
      status: 'modified',
      data: { title: 'Work in progress' },
    });
    const kept = expectStatus(await admin.get(`/api/admin/change-sets/${setId}/timeline`), 200)
      .json<{ items: Array<{ kind: string; item: unknown }> }>()
      .items.find((event) => event.kind === 'item.draftKept');
    expect(kept?.item).toEqual({ entryId: entry.id, locale: 'en', fromVersion: null, toVersion: null });
    const audit = await db()
      .selectFrom('audit_events')
      .select('metadata')
      .where('action', '=', 'content.publish')
      .where('target_id', '=', entry.id)
      .orderBy('occurred_at', 'desc')
      .executeTakeFirstOrThrow();
    expect(audit.metadata).toMatchObject({ draftKept: ['en'], via: 'change_set' });
    const event = await db()
      .selectFrom('outbox_events')
      .select('payload')
      .where('type', '=', 'change_set.shipped')
      .where('aggregate_id', '=', setId)
      .executeTakeFirstOrThrow();
    expect(event.payload).toMatchObject({ draftKept: [{ entryId: entry.id, locale: 'en' }] });
  });

  it('marks ordinary items as not pulled in the review', async () => {
    const entry = await createPost('Ordinary');
    const set = expectStatus(
      await admin.post('/api/admin/change-sets', { title: 'Ordinary' }),
      201,
    ).json<ChangeSet>();
    expectStatus(
      await admin.post(`/api/admin/change-sets/${set.id}/items`, {
        modelKey: 'post',
        entryId: entry.id,
        action: 'publish',
      }),
      200,
    );
    const review = expectStatus(await admin.get(`/api/admin/change-sets/${set.id}/review`), 200).json<{
      entries: ReviewEntry[];
    }>();
    expect(review.entries[0]).toMatchObject({ pulled: false, draftVersion: expect.any(Number) as number });
  });

  it('refuses a target that moved since the pull, then ships the overwrite the dry run chose', async () => {
    const entry = await createPost('Upstream state');
    await publish('post', entry.id);
    const expected = await hashOf(post, await publishedData(entry.id));
    const untouched = await createPost('Untouched');
    await publish('post', untouched.id);
    const untouchedHash = await hashOf(post, await publishedData(untouched.id));
    // Edited and published here after the upstream's state.
    await editDraft('post', entry.id, { title: 'Edited here' });
    await publish('post', entry.id);

    const refused = await pulledSet('Moved', [
      postItem(untouched.id, promotion(postData('Untouched, pulled'), untouchedHash)),
      postItem(entry.id, promotion(postData('Pulled'), expected)),
    ]);
    await expectTargetMoved(refused, [entry.id]);
    // Nothing of the set went live.
    expect((await publishedData(entry.id))[id(post, 'title')]).toBe('Edited here');
    expect((await publishedData(untouched.id))[id(post, 'title')]).toBe('Untouched');

    const overwriteHash = await hashOf(post, await publishedData(entry.id));
    const overwrite = await pulledSet('Overwrite', [
      postItem(entry.id, promotion(postData('Pulled over'), expected, overwriteHash)),
    ]);
    await shipOk(overwrite);
    expect((await publishedData(entry.id))[id(post, 'title')]).toBe('Pulled over');
  });

  it('refuses an overwrite when the target changed again after the dry run', async () => {
    const entry = await createPost('Here');
    await publish('post', entry.id);
    const dryRunHash = await hashOf(post, await publishedData(entry.id));
    const setId = await pulledSet('Pinned overwrite', [
      postItem(entry.id, promotion(postData('Pulled'), await hashOf(post, postData('Upstream')), dryRunHash)),
    ]);
    await editDraft('post', entry.id, { title: 'Here again' });
    await publish('post', entry.id);
    await expectTargetMoved(setId, [entry.id]);
    expect((await publishedData(entry.id))[id(post, 'title')]).toBe('Here again');
  });

  it('unpublishes through the same guard', async () => {
    const gone = await createPost('Gone');
    await publish('post', gone.id);
    const moved = await createPost('Moved');
    await publish('post', moved.id);
    const movedHash = await hashOf(post, await publishedData(moved.id));
    await editDraft('post', moved.id, { title: 'Moved again' });
    await publish('post', moved.id);

    const refused = await pulledSet('Unpublish moved', [
      postItem(moved.id, promotion(null, movedHash), 'unpublish'),
    ]);
    await expectTargetMoved(refused, [moved.id]);
    expect(await headOf(moved.id, 'published')).toBeDefined();

    const setId = await pulledSet('Unpublish', [
      postItem(gone.id, promotion(null, await hashOf(post, await publishedData(gone.id))), 'unpublish'),
    ]);
    await shipOk(setId);
    expect(await headOf(gone.id, 'published')).toBeUndefined();
    expect((await deliver(`posts/${gone.id}`)).statusCode).toBe(404);
    // The draft stays.
    expect((await getEntry('post', gone.id)).data).toMatchObject({ title: 'Gone' });
  });

  it('ignores entries with no heads in admin lists, delivery and the unassigned list', async () => {
    const entryId = await bareEntry(post);
    const listed = expectStatus(await admin.get('/api/admin/content/post?pageSize=100'), 200).json<{
      items: Array<{ id: string }>;
    }>();
    expect(listed.items.map((item) => item.id)).not.toContain(entryId);
    expect((await admin.get(`/api/admin/content/post/${entryId}`)).statusCode).toBe(404);
    const delivered = expectStatus(await deliver('posts?pageSize=100'), 200).json<{
      data: Array<{ id: string }>;
    }>();
    expect(delivered.data.map((item) => item.id)).not.toContain(entryId);
    expect((await deliver(`posts/${entryId}`)).statusCode).toBe(404);
    const unassigned = expectStatus(await admin.get('/api/admin/change-sets/unassigned'), 200).json<{
      items: Array<{ entryId: string }>;
    }>();
    expect(unassigned.items.map((item) => item.entryId)).not.toContain(entryId);
  });

  it('gives entries with no heads no health findings', async () => {
    const entryId = await bareEntry(post);
    const env = {
      db: db(),
      snapshot: (await loadSnapshot(db())).forSite(PRIMARY_SITE_ID),
      staleDays: 30,
    };
    expect(await evaluateEntry(env, entryId)).toEqual([]);
    await sweepPage(env, { after: null, limit: 10_000 });
    expect(
      await db().selectFrom('content_health_findings').select('id').where('entry_id', '=', entryId).execute(),
    ).toEqual([]);
  });

  it('refuses to create an entry whose ID exists on this instance, in any workspace', async () => {
    const other = expectStatus(
      await admin.post('/api/admin/sites', { key: 'pulltaken', name: 'Pull taken' }),
      201,
    ).json<{ id: string }>();
    const taken = randomUUID();
    await db()
      .insertInto('entries')
      .values({ id: taken, site_id: other.id, model_id: post.definition.id })
      .execute();
    const setId = await pulledSet('Taken', [newItem(taken, promotion(postData('Taken'), null))]);
    await expectTargetMoved(setId, [taken]);
    const response = await ship(setId);
    // Nothing says where the ID is used.
    expect(response.json<{ error: { message: string } }>().error.message).not.toMatch(/workspace/i);
    expect(await db().selectFrom('entries').select('site_id').where('id', '=', taken).execute()).toEqual([
      { site_id: other.id },
    ]);
  });

  it('lets only the first of two pulled sets create the same entry', async () => {
    const entryId = randomUUID();
    const first = await pulledSet('First', [newItem(entryId, promotion(postData('First'), null))]);
    const second = await pulledSet('Second', [newItem(entryId, promotion(postData('Second'), null))]);
    await shipOk(first);
    await expectTargetMoved(second, [entryId]);
    expect((await getEntry('post', entryId)).data).toMatchObject({ title: 'First' });
  });

  it('does not count entries with no heads', async () => {
    const counted = async () =>
      expectStatus(await admin.get('/api/admin/content-counts'), 200)
        .json<{ counts: Array<{ modelKey: string; total: number }> }>()
        .counts.find((count) => count.modelKey === 'post')?.total;
    const total = await counted();
    await bareEntry(post);
    expect(await counted()).toBe(total);
  });

  it('ships a pulled item together with a schema change that converts stored values', async () => {
    const converting = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'essay',
      label: 'Essay',
      fields: [
        { apiKey: 'title', label: 'Title', type: 'string', required: true },
        { apiKey: 'body', label: 'Body', type: 'text' },
      ],
    });
    const token = await createDeliveryToken(db(), [{ modelId: converting.definition.id }]);
    const entry = expectStatus(
      await admin.post('/api/admin/content/essay', { data: { title: 'Plain', body: 'Plain body' } }),
      201,
    ).json<EntryBody>();
    await publish('essay', entry.id);
    const dirty = expectStatus(
      await admin.post('/api/admin/content/essay', { data: { title: 'Dirty', body: 'Dirty body' } }),
      201,
    ).json<EntryBody>();
    await publish('essay', dirty.id);
    // Hashed before the conversion, as the upstream hashed its state before the set shipped.
    const expected = await hashOf(converting, await publishedData(entry.id));
    const dirtyExpected = await hashOf(converting, await publishedData(dirty.id));
    await editDraft('essay', dirty.id, { title: 'Dirty draft' });

    const set = expectStatus(
      await admin.post('/api/admin/change-sets', { title: 'Rich' }),
      201,
    ).json<ChangeSet>();
    const bodyId = id(converting, 'body');
    expectStatus(
      await admin.put(`/api/admin/change-sets/${set.id}/schema/${converting.definition.id}`, {
        category: 'model',
        baseVersion: converting.version,
        definition: {
          ...converting.definition,
          fields: converting.definition.fields.map((field) =>
            field.id === bodyId ? { ...field, type: 'richtext', settings: {}, editor: undefined } : field,
          ),
        },
      }),
      200,
    );
    const rich = (text: string) => ({
      format: 'shapio-richtext',
      version: 1,
      doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    });
    const item = (entryId: string, title: string, hash: string): NewPromotionItem => ({
      entryId,
      modelId: converting.definition.id,
      locale: 'en',
      action: 'publish',
      promotion: promotion({ [id(converting, 'title')]: title, [bodyId]: rich(`${title} body`) }, hash),
    });
    await insertPromotionItems(
      set.id,
      [item(entry.id, 'Pulled', expected), item(dirty.id, 'Pulled dirty', dirtyExpected)],
      db(),
    );

    const shipping = await ship(set.id);
    expect([200, 202]).toContain(shipping.statusCode);
    await drainJobs(worker, db(), { types: [PUBLISHING_JOBS.changeSetShip, 'schema.followUp'] });
    const shipped = await getSet(set.id);
    expect(shipped).toMatchObject({ status: 'shipped', error: null });

    const delivered = expectStatus(
      await testApp.app.inject({
        method: 'GET',
        url: `/api/content/essays/${entry.id}`,
        headers: { authorization: `Bearer ${token}` },
      }),
      200,
    ).json<{ data: { title: string; body: unknown } }>();
    expect(delivered.data).toMatchObject({ title: 'Pulled', body: rich('Pulled body') });
    // The clean draft (converted with the published head) follows; the dirty one is kept, converted.
    expect(await getEntry('essay', entry.id)).toMatchObject({
      status: 'published',
      data: { title: 'Pulled' },
    });
    const kept = await getEntry('essay', dirty.id);
    expect(kept).toMatchObject({ status: 'modified', data: { title: 'Dirty draft' } });
    expect(kept.data.body).toMatchObject({ format: 'shapio-richtext' });
    expect(await timelineKinds(set.id)).toContain('item.draftKept');
  });
});
