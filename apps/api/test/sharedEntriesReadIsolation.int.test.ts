import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SITE_HEADER, PRIMARY_SITE_ID } from '../src/constants/sites.js';
import { APP_ROLE_IDS } from '../src/permissions/appRoles.js';
import { createAdmin, login, nextTestIp } from './helpers/adminIdentity.js';
import { APP_PASSWORD, createAppRole, type AppSessionBody } from './helpers/appUsers.js';
import {
  createDefinition,
  createRole,
  createTokenForRole,
  expectStatus,
  fieldIdOf,
} from './helpers/content.js';
import { graphql } from './helpers/graphql.js';
import { bearer, createSharedWorld, fullReadGrants, type SharedWorld } from './helpers/sharedEntryReads.js';
import { useTestDatabase } from './helpers/testDatabase.js';

type Entry = Record<string, unknown> & { id: string };
type ListBody = { data: Entry[] };
type ItemBody = { data: Entry };

const namesOf = (response: LightMyRequestResponse) =>
  expectStatus(response, 200)
    .json<ListBody>()
    .data.map((entry) => entry.name)
    .sort();

/**
 * What a reading workspace never sees of a home (plan shared-content, D2, D5, §5): the home's drafts (through
 * delivery, drafts mode, GraphQL, admin, preview, populate and filters), the home's links to its own types,
 * and anything of a type that is not homed. A third workspace reads the shared entries and nothing else.
 */
describe('shared entries: read isolation', () => {
  const database = useTestDatabase();
  let world: SharedWorld;
  const tokens = { drafts: '', other: '', network: '' };
  let postWithDraftAuthor = '';

  beforeAll(async () => {
    world = await createSharedWorld(database.current);
    // A reader may add a link only to a published entry (D8): the links are stored while the author is
    // published, and the home unpublishes it after.
    await world.publish('author', world.entries.draftOnly);
    postWithDraftAuthor = await world.createEntry(
      'post',
      {
        title: 'Draft links',
        author: world.entries.draftOnly,
        related: [world.entries.draftOnly, world.entries.ada],
      },
      'blog',
    );
    await world.unpublish('author', world.entries.draftOnly);
    tokens.drafts = await world.token('blog', [
      ...fullReadGrants(world),
      { action: 'readDrafts', modelId: null },
    ]);
    tokens.other = await world.token('other', fullReadGrants(world));
    const networkRole = await createRole(database.current.db, 'admin', [
      ...fullReadGrants(world),
      { action: 'readDrafts', modelId: null },
    ]);
    tokens.network = await createTokenForRole(database.current.db, networkRole);
  });

  afterAll(async () => {
    await world.close();
  });

  describe("the home's drafts never leave it", () => {
    it('drafts mode in the blog reads the blog’s drafts and the home’s published entries', async () => {
      const read = (url: string) => world.get(url, bearer(tokens.drafts));
      expect(namesOf(await read('/api/content/authors?publicationState=draft'))).toEqual(['Ada', 'Bob']);
      expect(
        (await read(`/api/content/authors/${world.entries.draftOnly}?publicationState=draft`)).statusCode,
      ).toBe(404);
      const post = expectStatus(
        await read(
          `/api/content/posts/${postWithDraftAuthor}?publicationState=draft&populate=author,related`,
        ),
        200,
      ).json<ItemBody>();
      // The blog's own draft is read; its links to the home's draft-only author are hidden.
      expect(post.data.title).toBe('Draft links');
      expect(post.data.author).toBeNull();
      expect((post.data.related as Entry[]).map((entry) => entry.name)).toEqual(['Ada']);
      const filtered = expectStatus(
        await read('/api/content/posts?publicationState=draft&filters[author][$notNull]=true'),
        200,
      ).json<ListBody>();
      expect(filtered.data.map((entry) => entry.title)).not.toContain('Draft links');
    });

    it('GraphQL drafts mode reads the home’s published entries only', async () => {
      const result = await graphql<{ authors: { nodes: Array<{ name: string }> } }>(
        world.testApp.app,
        '{ authors(publicationState: DRAFT) { nodes { name } } }',
        { headers: bearer(tokens.drafts) },
      );
      expect(result.body.errors).toBeUndefined();
      expect(result.body.data?.authors.nodes.map((node) => node.name).sort()).toEqual(['Ada', 'Bob']);
    });

    it('a network admin token sent to the blog reads as the blog: published shared entries only', async () => {
      const headers = { ...bearer(tokens.network), [SITE_HEADER]: 'blog' };
      expect(namesOf(await world.get('/api/content/authors?publicationState=draft', headers))).toEqual([
        'Ada',
        'Bob',
      ]);
      expect((await world.get(`/api/content/authors/${world.entries.draftOnly}`, headers)).statusCode).toBe(
        404,
      );
    });

    it("admin reads in the blog show the home's published version, never a draft", async () => {
      type AdminList = { items: Array<{ data: Entry }> };
      const list = expectStatus(
        await world.admin('GET', '/api/admin/content/author', undefined, 'blog'),
        200,
      ).json<AdminList>();
      expect(list.items.map((item) => item.data.name).sort()).toEqual(['Ada', 'Bob']);
      const searched = expectStatus(
        await world.admin(
          'GET',
          '/api/admin/content/author?filters[name][$eq]=Draft%20only',
          undefined,
          'blog',
        ),
        200,
      ).json<AdminList>();
      expect(searched.items).toEqual([]);
      const ada = expectStatus(
        await world.admin('GET', `/api/admin/content/author/${world.entries.ada}`, undefined, 'blog'),
        200,
      ).json<{ data: Entry; locales: Array<{ status: string }> }>();
      expect(ada.data.name).toBe('Ada');
      expect(ada.locales.every((locale) => locale.status === 'published')).toBe(true);
      // In the home the draft edit is what the editor sees.
      const inHome = expectStatus(
        await world.admin('GET', `/api/admin/content/author/${world.entries.ada}`),
        200,
      ).json<{ data: Entry }>();
      expect(inHome.data.name).toBe('Ada (draft edit)');
    });

    it("an admin filter in the blog cannot probe a shared entry's links to the home's own types", async () => {
      type AdminList = { items: Array<{ data: Entry }> };
      const probe = expectStatus(
        await world.admin(
          'GET',
          `/api/admin/content/author?filters[featuredPages][$eq]=${world.entries.page}`,
          undefined,
          'blog',
        ),
        200,
      ).json<AdminList>();
      expect(probe.items).toEqual([]);
      const notNull = expectStatus(
        await world.admin(
          'GET',
          '/api/admin/content/author?filters[featuredPages][$notNull]=true',
          undefined,
          'blog',
        ),
        200,
      ).json<AdminList>();
      expect(notNull.items).toEqual([]);
    });

    it("a preview in the blog populates the home's published entries only", async () => {
      const created = expectStatus(
        await world.admin(
          'POST',
          '/api/admin/preview/tokens',
          { modelKey: 'post', entryId: postWithDraftAuthor },
          'blog',
        ),
        201,
      ).json<{ token: string }>();
      const preview = expectStatus(
        await world.get(
          `/api/preview/content/posts/${postWithDraftAuthor}?populate=author,related`,
          bearer(created.token),
        ),
        200,
      ).json<ItemBody>();
      expect(preview.data.author).toBeNull();
      expect((preview.data.related as Entry[]).map((entry) => entry.name)).toEqual(['Ada']);
    });
  });

  describe('another workspace', () => {
    const read = (url: string) => world.get(url, bearer(tokens.other));

    it('reads the shared entries', async () => {
      expect(namesOf(await read('/api/content/authors'))).toEqual(['Ada', 'Bob']);
    });

    it('cannot read a type of the home that is not homed', async () => {
      expect(expectStatus(await read('/api/content/pages'), 200).json<ListBody>().data).toEqual([]);
      expect((await read(`/api/content/pages/${world.entries.page}`)).statusCode).toBe(404);
      const result = await graphql<{ pages: { nodes: unknown[] } }>(
        world.testApp.app,
        '{ pages { nodes { id } } }',
        {
          headers: bearer(tokens.other),
        },
      );
      expect(result.body.errors).toBeUndefined();
      expect(result.body.data?.pages.nodes).toEqual([]);
    });

    it("cannot read the blog's posts", async () => {
      expect(expectStatus(await read('/api/content/posts'), 200).json<ListBody>().data).toEqual([]);
      expect((await read(`/api/content/posts/${postWithDraftAuthor}`)).statusCode).toBe(404);
    });
  });

  describe('health in the reading workspace', () => {
    it('the health sweep flags a link to an unpublished home entry, without naming it', async () => {
      // Creating the post queued its health check; the world's worker runs it.
      await world.runJobs();
      type Finding = { entryId: string; rule: string; params: Record<string, unknown>; targetTitle?: string };
      const findings = expectStatus(
        await world.admin('GET', '/api/admin/content-health?rule=relationUnpublished', undefined, 'blog'),
        200,
      ).json<{ items: Finding[] }>().items;
      const onPost = findings.filter((finding) => finding.entryId === postWithDraftAuthor);
      expect(onPost.map((finding) => finding.params.targetEntryId).sort()).toEqual(
        [world.entries.draftOnly, world.entries.draftOnly].sort(),
      );
      // The linked entry is the home's: its draft title is never shown in the blog.
      expect(onPost.every((finding) => finding.targetTitle === undefined)).toBe(true);
      // A link to a published shared entry is fine.
      expect(findings.some((finding) => finding.params.targetEntryId === world.entries.ada)).toBe(false);
    });
  });

  describe('"own entries" grants on rows read from another workspace (D5)', () => {
    /** An admin whose only role is these grants (admin users are instance-wide). */
    const adminWith = async (...roles: Array<Parameters<typeof createRole>[2]>) => {
      const roleIds = await Promise.all(
        roles.map((grants) => createRole(database.current.db, 'admin', grants)),
      );
      const keys = await database.current.db
        .selectFrom('admin_roles')
        .select('key')
        .where('id', 'in', roleIds)
        .execute();
      const session = await login(
        world.testApp.app,
        await createAdmin(database.current.db, { roleKeys: keys.map((row) => row.key) }),
      );
      return (method: 'GET' | 'POST', url: string, payload?: object, site?: string) =>
        world.testApp.app.inject({
          method,
          url,
          headers: { ...session.headers, ...(site ? { [SITE_HEADER]: site } : {}) },
          ...(payload ? { payload } : {}),
        });
    };
    type AdminList = { items: Array<{ id: string; data: Entry }> };

    it('an admin matches none of the home entries they created themselves', async () => {
      const { author } = world.models;
      const as = await adminWith([
        { action: 'read', modelId: author.definition.id, condition: 'ownedByPrincipal' },
        { action: 'create', modelId: author.definition.id },
        { action: 'publish', modelId: author.definition.id },
      ]);
      const mine = expectStatus(
        await as('POST', '/api/admin/content/author', {
          locale: 'en',
          data: { name: 'Mine', bio: 'Mine bio' },
        }),
        201,
      ).json<{ id: string }>().id;
      expectStatus(await as('POST', `/api/admin/content/author/${mine}/publish`, { locales: ['en'] }), 200);
      try {
        // In the home the row rule holds: their own entry, nobody else's.
        const inHome = expectStatus(await as('GET', '/api/admin/content/author'), 200).json<AdminList>();
        expect(inHome.items.map((item) => item.data.name)).toEqual(['Mine']);
        // In the blog the same rule matches no home row.
        const inBlog = expectStatus(
          await as('GET', '/api/admin/content/author', undefined, 'blog'),
          200,
        ).json<AdminList>();
        expect(inBlog.items).toEqual([]);
        expect((await as('GET', `/api/admin/content/author/${mine}`, undefined, 'blog')).statusCode).toBe(
          404,
        );
      } finally {
        await world.unpublish('author', mine);
        expectStatus(await world.admin('DELETE', `/api/admin/content/author/${mine}`), 204);
      }
    });

    it("an admin's row-specific field mask never widens on a home entry they created", async () => {
      const { author } = world.models;
      const as = await adminWith(
        [{ action: 'read', modelId: author.definition.id, fieldIds: [fieldIdOf(author, 'name')] }],
        [
          { action: 'read', modelId: author.definition.id, condition: 'ownedByPrincipal' },
          { action: 'create', modelId: author.definition.id },
          { action: 'publish', modelId: author.definition.id },
        ],
      );
      const mine = expectStatus(
        await as('POST', '/api/admin/content/author', {
          locale: 'en',
          data: { name: 'Mine', bio: 'Mine bio' },
        }),
        201,
      ).json<{ id: string }>().id;
      expectStatus(await as('POST', `/api/admin/content/author/${mine}/publish`, { locales: ['en'] }), 200);
      try {
        const inHome = expectStatus(await as('GET', `/api/admin/content/author/${mine}`), 200).json<{
          data: Entry;
        }>();
        expect(inHome.data.bio).toBe('Mine bio');
        const inBlog = expectStatus(
          await as('GET', `/api/admin/content/author/${mine}`, undefined, 'blog'),
          200,
        ).json<{ data: Entry }>();
        expect(inBlog.data).toEqual({ name: 'Mine' });
        const listed = expectStatus(
          await as('GET', '/api/admin/content/author', undefined, 'blog'),
          200,
        ).json<AdminList>();
        expect(listed.items.find((item) => item.id === mine)?.data).toEqual({ name: 'Mine' });
      } finally {
        await world.unpublish('author', mine);
        expectStatus(await world.admin('DELETE', `/api/admin/content/author/${mine}`), 204);
      }
    });

    it('an app user of the blog matches no home row, whatever its owner column says', async () => {
      const { author } = world.models;
      const { db } = database.current;
      const role = await createAppRole(db, [
        { action: 'read', modelId: author.definition.id, condition: 'ownedByPrincipal' },
      ]);
      expectStatus(
        await world.admin('PUT', `/api/admin/sites/${world.blogId}/app-roles`, {
          // Only the ownership grant applies (the blog's public role reads every author's name).
          public: [],
          authenticated: [role],
        }),
        200,
      );
      const session = expectStatus(
        await world.testApp.app.inject({
          method: 'POST',
          url: '/api/app-auth/register',
          remoteAddress: nextTestIp(),
          headers: { [SITE_HEADER]: 'blog' },
          payload: { email: 'blog-owner@example.com', password: APP_PASSWORD, name: 'Blog owner' },
        }),
        201,
      ).json<{ session: AppSessionBody }>().session;
      // No API path lets a blog user own a home entry; the column is set by hand so the rule has a row to match.
      await db
        .updateTable('entries')
        .set({ owner_app_user_id: session.user.id })
        .where('id', '=', world.entries.bob)
        .execute();
      try {
        const headers = { ...bearer(session.accessToken), [SITE_HEADER]: 'blog' };
        expect(
          expectStatus(await world.get('/api/content/authors', headers), 200).json<ListBody>().data,
        ).toEqual([]);
        expect((await world.get(`/api/content/authors/${world.entries.bob}`, headers)).statusCode).toBe(404);
        const result = await graphql<{ authors: { nodes: unknown[] } }>(
          world.testApp.app,
          '{ authors { nodes { id } } }',
          { headers },
        );
        expect(result.body.errors).toBeUndefined();
        expect(result.body.data?.authors.nodes).toEqual([]);
      } finally {
        await db
          .updateTable('entries')
          .set({ owner_app_user_id: null })
          .where('id', '=', world.entries.bob)
          .execute();
        expectStatus(
          await world.admin('PUT', `/api/admin/sites/${world.blogId}/app-roles`, {
            public: [APP_ROLE_IDS.public],
            authenticated: [],
          }),
          200,
        );
      }
    });
  });

  describe('GraphQL mutations follow the home', () => {
    it("drops a type's mutations from the blog's cached schema when it gets a home, and restores them when cleared", async () => {
      const badge = await createDefinition(
        world.schema,
        {
          kind: 'collection',
          apiKey: 'badge',
          label: 'Badge',
          fields: [{ apiKey: 'label', label: 'Label', type: 'string' }],
        },
        'models',
        'network',
      );
      const CREATE = 'mutation ($data: BadgeInput) { createBadge(data: $data) { id } }';
      const on = (site: string) => ({ ...world.owner.headers, [SITE_HEADER]: site });
      const mutationsOf = async (site: string) =>
        (
          await graphql<{ __schema: { mutationType: { fields: Array<{ name: string }> } | null } }>(
            world.testApp.app,
            '{ __schema { mutationType { fields { name } } } }',
            { headers: on(site) },
          )
        ).body.data?.__schema.mutationType?.fields.map((field) => field.name) ?? [];
      const create = (site: string) =>
        graphql<{ createBadge: { id: string } | null }>(world.testApp.app, CREATE, {
          headers: on(site),
          variables: { data: { label: `From ${site}` } },
        });
      const blogBadges = () =>
        database.current.db
          .selectFrom('entries')
          .select('id')
          .where('model_id', '=', badge.definition.id)
          .where('site_id', '=', world.blogId)
          .where('deleted_at', 'is', null)
          .execute();

      // Before: the blog's schema (built and cached now) has the mutation, and the document runs.
      expect(await mutationsOf('blog')).toContain('createBadge');
      const created = await create('blog');
      expect(created.body.errors).toBeUndefined();
      const id = created.body.data?.createBadge?.id ?? '';
      // The home route refuses while the blog holds the type's entries.
      expectStatus(await world.admin('DELETE', `/api/admin/content/badge/${id}`, undefined, 'blog'), 204);

      await world.setHome(badge.definition.id, PRIMARY_SITE_ID);
      for (const site of ['blog', 'other']) {
        expect(await mutationsOf(site), site).not.toContain('createBadge');
        const refused = await create(site);
        expect(refused.body.errors?.length, site).toBeGreaterThan(0);
        expect(refused.body.data ?? null, site).toBeNull();
      }
      // A delivery token's schema of the blog (another visibility) has no mutation of the type either.
      const token = await world.token('blog', [{ action: 'read', modelId: badge.definition.id }]);
      const tokenSchema = await graphql<{
        __schema: { mutationType: { fields: Array<{ name: string }> } | null };
      }>(world.testApp.app, '{ __schema { mutationType { fields { name } } } }', { headers: bearer(token) });
      expect(
        tokenSchema.body.data?.__schema.mutationType?.fields.map((field) => field.name) ?? [],
      ).not.toContain('createBadge');
      expect(await blogBadges()).toEqual([]);
      // The home keeps them.
      expect(await mutationsOf('default')).toContain('createBadge');

      await world.setHome(badge.definition.id, null);
      expect(await mutationsOf('blog')).toContain('createBadge');
      const again = await create('blog');
      expect(again.body.errors).toBeUndefined();
      expect(await blogBadges()).toHaveLength(1);
    });
  });
});
