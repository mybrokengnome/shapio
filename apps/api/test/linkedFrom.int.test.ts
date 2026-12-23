import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAdmin, login, type TestSession } from './helpers/adminIdentity.js';
import {
  createDefinition,
  createRole,
  expectStatus,
  fieldIdOf,
  roleKeyOf,
  type EntryBody,
  type ModelBody,
} from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { useTestDatabase } from './helpers/testDatabase.js';

type Referrer = {
  entryId: string;
  modelId: string;
  locale: string;
  state: string;
  title: string | null;
  status: string;
};
type ReferrersBody = {
  referrers: Referrer[];
  byModel: Array<{ modelId: string; entries: number }>;
  otherWorkspaces: { entries: number };
};
type ErrorBody = {
  error: { code: string; details: { referrers: Referrer[]; hidden: number; otherWorkspaces?: unknown } };
};

/**
 * "Linked from": who links to an entry, as the caller may see it. Listed once per linking entry (up to 10 per
 * content type) with a title and status, counted per type beyond the list, and never revealing an entry or a
 * type the caller may not read, in the read and in the delete refusal.
 */
describe('who links to an entry', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let admin: SchemaClient;
  let author: ModelBody;
  let post: ModelBody;
  let page: ModelBody;
  let memo: ModelBody;
  let reader: TestSession;
  let ownPosts: TestSession;
  let untitled: TestSession;

  const create = async (modelKey: string, data: Record<string, unknown>, publish = false) =>
    expectStatus(
      await admin.post(`/api/admin/content/${modelKey}`, { data, publish }),
      201,
    ).json<EntryBody>();
  const createAs = async (session: TestSession, modelKey: string, data: Record<string, unknown>) =>
    expectStatus(
      await testApp.app.inject({
        method: 'POST',
        url: `/api/admin/content/${modelKey}`,
        headers: session.headers,
        payload: { data },
      }),
      201,
    ).json<EntryBody>();
  const referrersAs = async (session: TestSession | null, id: string, locale?: string) => {
    const url = `/api/admin/content/author/${id}/referrers${locale ? `?locale=${locale}` : ''}`;
    const response = session
      ? await testApp.app.inject({ method: 'GET', url, headers: session.headers })
      : await admin.get(url);
    return expectStatus(response, 200);
  };
  const deleteAs = (session: TestSession, id: string) =>
    testApp.app.inject({
      method: 'DELETE',
      url: `/api/admin/content/author/${id}`,
      headers: session.headers,
    });

  beforeAll(async () => {
    testApp = await createTestApp(database.current, { schemaListen: false });
    admin = schemaClient(testApp.app, await createRoleToken(database.current.db));
    expectStatus(await admin.post('/api/admin/locales', { code: 'fr', label: 'French' }), 201);
    author = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'author',
      label: 'Author',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string', required: true }],
    });
    const linkTo = (apiKey: string) => ({
      apiKey,
      label: 'Author',
      type: 'relation',
      settings: { target: author.definition.id, cardinality: 'one' },
    });
    post = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'post',
      label: 'Post',
      localized: true,
      fields: [{ apiKey: 'title', label: 'Title', type: 'string', localized: true }, linkTo('author')],
    });
    page = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'page',
      label: 'Page',
      fields: [{ apiKey: 'title', label: 'Title', type: 'string' }, linkTo('featured')],
    });
    memo = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'memo',
      label: 'Memo',
      fields: [{ apiKey: 'title', label: 'Title', type: 'string' }, linkTo('author')],
    });
    const db = database.current.db;
    const authorId = author.definition.id;
    const readers = [
      { action: 'read' as const, modelId: authorId },
      { action: 'delete' as const, modelId: authorId },
      { action: 'read' as const, modelId: page.definition.id },
    ];
    // Reads posts and pages but not memos, and may delete authors.
    reader = await login(
      testApp.app,
      await createAdmin(db, {
        roleKeys: [
          await roleKeyOf(
            db,
            await createRole(db, 'admin', [...readers, { action: 'read', modelId: post.definition.id }]),
          ),
        ],
      }),
    );
    // Reads and writes only the posts it created.
    ownPosts = await login(
      testApp.app,
      await createAdmin(db, {
        roleKeys: [
          await roleKeyOf(
            db,
            await createRole(db, 'admin', [
              ...readers,
              { action: 'read', modelId: post.definition.id, condition: 'ownedByPrincipal' },
              { action: 'create', modelId: post.definition.id },
            ]),
          ),
        ],
      }),
    );
    // Reads every post, but not its title field.
    untitled = await login(
      testApp.app,
      await createAdmin(db, {
        roleKeys: [
          await roleKeyOf(
            db,
            await createRole(db, 'admin', [
              ...readers,
              { action: 'read', modelId: post.definition.id, fieldIds: [fieldIdOf(post, 'author')] },
            ]),
          ),
        ],
      }),
    );
  });
  afterAll(async () => {
    await testApp.app.close();
  });

  it('lists each linking entry once, titled, up to 10 per type, and counts every one per type', async () => {
    const linked = await create('author', { name: 'Ada' });
    const posts: EntryBody[] = [];
    for (let index = 0; index < 12; index += 1) {
      posts.push(await create('post', { title: `Post ${index}`, author: linked.id }, index % 2 === 0));
    }
    const homepage = await create('page', { title: 'Home', featured: linked.id }, true);
    // A second locale of the same post, and a published head besides its draft: still one line.
    const both = posts[0] as EntryBody;
    expectStatus(
      await admin.put(`/api/admin/content/post/${both.id}`, {
        locale: 'fr',
        expectedVersion: null,
        data: { title: 'Bonjour', author: linked.id },
      }),
      200,
    );

    const body = (await referrersAs(null, linked.id)).json<ReferrersBody>();
    expect(body.byModel).toEqual([
      { modelId: post.definition.id, entries: 12 },
      { modelId: page.definition.id, entries: 1 },
    ]);
    const ids = body.referrers.map((referrer) => referrer.entryId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(body.referrers.filter((referrer) => referrer.modelId === post.definition.id)).toHaveLength(10);
    // Newest first: the two oldest posts are past the list (the first was saved again, in French).
    expect(ids).not.toContain(posts[1]?.id);
    expect(ids).not.toContain(posts[2]?.id);
    expect(body.referrers.find((referrer) => referrer.entryId === homepage.id)).toEqual({
      entryId: homepage.id,
      modelId: page.definition.id,
      locale: 'en',
      state: 'draft',
      title: 'Home',
      status: 'published',
    });
    expect(body.referrers.find((referrer) => referrer.entryId === posts[11]?.id)).toMatchObject({
      title: 'Post 11',
      status: 'draft',
    });
    expect(body.referrers.find((referrer) => referrer.entryId === both.id)).toMatchObject({
      locale: 'en',
      title: 'Post 0',
      status: 'published',
    });

    // Shown in the editor's locale when the entry links from it.
    const french = (await referrersAs(null, linked.id, 'fr')).json<ReferrersBody>();
    expect(french.referrers.find((referrer) => referrer.entryId === both.id)).toMatchObject({
      locale: 'fr',
      title: 'Bonjour',
      status: 'draft',
    });
    expect(french.referrers.find((referrer) => referrer.entryId === homepage.id)?.locale).toBe('en');
  });

  it('never lists or counts a type the caller may not read, and says nothing of it', async () => {
    const linked = await create('author', { name: 'Grace' });
    const fromPost = await create('post', { title: 'Visible', author: linked.id });
    const fromMemo = await create('memo', { title: 'Secret memo', author: linked.id });

    const response = await referrersAs(reader, linked.id);
    expect(response.json<ReferrersBody>()).toEqual({
      referrers: [expect.objectContaining({ entryId: fromPost.id, title: 'Visible' })],
      byModel: [{ modelId: post.definition.id, entries: 1 }],
      otherWorkspaces: expect.objectContaining({ entries: 0 }) as unknown,
    });
    expect(response.body).not.toContain(fromMemo.id);
    expect(response.body).not.toContain(memo.definition.id);
    expect(response.body).not.toContain('hidden');

    // A full reader sees both.
    expect((await referrersAs(null, linked.id)).json<ReferrersBody>().byModel).toHaveLength(2);
  });

  it('counts exactly what a row filter lets the caller read', async () => {
    const linked = await create('author', { name: 'Barbara' });
    const own = [
      await createAs(ownPosts, 'post', { title: 'Mine 1', author: linked.id }),
      await createAs(ownPosts, 'post', { title: 'Mine 2', author: linked.id }),
    ];
    const others: EntryBody[] = [];
    for (let index = 0; index < 3; index += 1) {
      others.push(await create('post', { title: `Theirs ${index}`, author: linked.id }));
    }

    const response = await referrersAs(ownPosts, linked.id);
    const body = response.json<ReferrersBody>();
    expect(body.byModel).toEqual([{ modelId: post.definition.id, entries: 2 }]);
    expect(body.referrers.map((referrer) => referrer.entryId).sort()).toEqual(
      own.map((item) => item.id).sort(),
    );
    for (const other of others) {
      expect(response.body).not.toContain(other.id);
    }
  });

  it('leaves out the title where the caller may not read the title field', async () => {
    const linked = await create('author', { name: 'Hedy' });
    const linking = await create('post', { title: 'Hidden title', author: linked.id });
    const response = await referrersAs(untitled, linked.id);
    expect(response.json<ReferrersBody>().referrers).toEqual([
      expect.objectContaining({ entryId: linking.id, title: null, status: 'draft' }),
    ]);
    expect(response.body).not.toContain('Hidden title');
  });

  describe('delete refusal', () => {
    it('lists the readable referrers and counts the others, never naming them', async () => {
      const linked = await create('author', { name: 'Katherine' });
      const fromPost = await create('post', { title: 'Readable link', author: linked.id });
      const fromMemo = await create('memo', { title: 'Unreadable link', author: linked.id });

      const refused = await deleteAs(reader, linked.id);
      expect(refused.statusCode).toBe(409);
      const { error } = refused.json<ErrorBody>();
      expect(error.code).toBe('ENTRY_REFERENCED');
      expect(error.details).toEqual({
        referrers: [expect.objectContaining({ entryId: fromPost.id, modelId: post.definition.id })],
        hidden: 1,
      });
      expect(refused.body).not.toContain(fromMemo.id);
      expect(refused.body).not.toContain(memo.definition.id);
      expect(refused.body).not.toContain('Unreadable link');
    });

    it('is refused when only entries the caller may not read link here', async () => {
      const linked = await create('author', { name: 'Margaret' });
      const fromMemo = await create('memo', { title: 'Only link', author: linked.id });

      const refused = await deleteAs(reader, linked.id);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<ErrorBody>().error.details).toEqual({ referrers: [], hidden: 1 });
      expect(refused.body).not.toContain(fromMemo.id);
      expect(refused.body).not.toContain(memo.definition.id);
      // Still there.
      expectStatus(await admin.get(`/api/admin/content/author/${linked.id}`), 200);
    });

    it('lists every linking entry with nothing hidden for a full reader, and deletes once unlinked', async () => {
      const linked = await create('author', { name: 'Annie' });
      const fromMemo = await create('memo', { title: 'Memo link', author: linked.id });
      const refused = await admin.delete(`/api/admin/content/author/${linked.id}`);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<ErrorBody>().error.details).toEqual({
        referrers: [expect.objectContaining({ entryId: fromMemo.id, title: 'Memo link' })],
        hidden: 0,
      });
      expectStatus(await admin.delete(`/api/admin/content/memo/${fromMemo.id}`), 204);
      expectStatus(await admin.delete(`/api/admin/content/author/${linked.id}`), 204);
    });
  });
});
