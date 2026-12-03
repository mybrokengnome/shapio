import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRIMARY_SITE_ID } from '../src/constants/sites.js';
import * as sharedEntriesRepository from '../src/repositories/sharedEntries.js';
import {
  createDefinition,
  expectStatus,
  fieldIdOf,
  runContentSchemaJobs,
  type ModelBody,
} from './helpers/content.js';
import { graphql } from './helpers/graphql.js';
import {
  bearer,
  createSharedWorld,
  fullReadGrants,
  statementsOf,
  type SharedWorld,
} from './helpers/sharedEntryReads.js';
import { useTestDatabase } from './helpers/testDatabase.js';

type Entry = Record<string, unknown> & { id: string };
type ListBody = { data: Entry[]; meta: { snapshot: number; pagination: { total: number } } };
type ItemBody = { data: Entry; meta: { snapshot: number } };

const namesOf = (response: LightMyRequestResponse) =>
  expectStatus(response, 200)
    .json<ListBody>()
    .data.map((entry) => entry.name)
    .sort();
const titlesOf = (response: LightMyRequestResponse) =>
  expectStatus(response, 200)
    .json<ListBody>()
    .data.map((entry) => entry.title)
    .sort();

/**
 * Shared entries read from another workspace (plan shared-content, D2, D3, D5, D7): the blog reads its own
 * posts plus the home's published authors and settings, through REST, GraphQL, populate, filters, admin
 * reads, previews, counts and pinned snapshots, under the blog's roles. Never the home's drafts.
 */
describe('shared entries: reads from another workspace', () => {
  const database = useTestDatabase();
  let world: SharedWorld;
  const posts = { ada: '', none: '', draftAuthor: '' };
  const tokens = { full: '', masked: '' };

  const blog = (url: string, token = tokens.full) => world.get(url, bearer(token));

  beforeAll(async () => {
    world = await createSharedWorld(database.current);
    const { entries } = world;
    posts.ada = await world.createEntry(
      'post',
      { title: 'With Ada', author: entries.ada, related: [entries.bob] },
      'blog',
    );
    posts.none = await world.createEntry('post', { title: 'No author' }, 'blog');
    // A reader may add a link only to a published entry (D8): the link is stored while the author is
    // published, and the home unpublishes it after.
    await world.publish('author', entries.draftOnly);
    posts.draftAuthor = await world.createEntry(
      'post',
      { title: 'Draft author', author: entries.draftOnly },
      'blog',
    );
    await world.unpublish('author', entries.draftOnly);
    for (const id of Object.values(posts)) {
      await world.publish('post', id, 'blog');
    }
    tokens.full = await world.token('blog', fullReadGrants(world));
    const { author, post } = world.models;
    tokens.masked = await world.token('blog', [
      { action: 'read', modelId: post.definition.id },
      {
        action: 'read',
        modelId: author.definition.id,
        fieldIds: [fieldIdOf(author, 'name'), fieldIdOf(author, 'featuredPages')],
      },
    ]);
  });

  afterAll(async () => {
    await world.close();
  });

  describe('REST delivery', () => {
    it("lists and gets the home's published authors, never a draft", async () => {
      expect(namesOf(await blog('/api/content/authors'))).toEqual(['Ada', 'Bob']);
      const ada = expectStatus(await blog(`/api/content/authors/${world.entries.ada}`), 200).json<ItemBody>();
      expect(ada.data.name).toBe('Ada');
      expect((await blog(`/api/content/authors/${world.entries.draftOnly}`)).statusCode).toBe(404);
      // `meta.snapshot` is the blog's own number.
      expect(ada.meta.snapshot).toBe(await world.currentSeq(world.blogId));
    });

    it("reads the home's singleton", async () => {
      const settings = expectStatus(await blog('/api/content/settings'), 200).json<ItemBody>();
      expect(settings.data.siteName).toBe('Home settings');
    });

    it('filters on the shared type’s own fields', async () => {
      expect(namesOf(await blog('/api/content/authors?filters[name][$eq]=Bob'))).toEqual(['Bob']);
      expect(namesOf(await blog('/api/content/authors?filters[name][$eq]=Draft%20only'))).toEqual([]);
    });

    it("populates the blog's posts with the home's published authors", async () => {
      const list = expectStatus(await blog('/api/content/posts?populate=author'), 200).json<ListBody>();
      const byTitle = new Map(list.data.map((entry) => [entry.title, entry]));
      expect((byTitle.get('With Ada')?.author as Entry | null)?.name).toBe('Ada');
      // A link to an author the home never published is hidden, as any unpublished target.
      expect(byTitle.get('Draft author')?.author).toBeNull();
      expect(byTitle.get('No author')?.author).toBeNull();
      const plain = expectStatus(await blog(`/api/content/posts/${posts.ada}`), 200).json<ItemBody>();
      expect(plain.data.author).toBe(world.entries.ada);
    });

    it('populates an any-entry relation with a shared entry', async () => {
      const item = expectStatus(
        await blog(`/api/content/posts/${posts.ada}?populate=related`),
        200,
      ).json<ItemBody>();
      expect((item.data.related as Entry[]).map((entry) => entry.name)).toEqual(['Bob']);
    });

    it('counts a hidden author as null in $null and $notNull', async () => {
      expect(titlesOf(await blog('/api/content/posts?filters[author][$notNull]=true'))).toEqual(['With Ada']);
      expect(titlesOf(await blog('/api/content/posts?filters[author][$null]=true'))).toEqual([
        'Draft author',
        'No author',
      ]);
      expect(titlesOf(await blog(`/api/content/posts?filters[author][$eq]=${world.entries.ada}`))).toEqual([
        'With Ada',
      ]);
      expect(
        titlesOf(await blog(`/api/content/posts?filters[author][$eq]=${world.entries.draftOnly}`)),
      ).toEqual([]);
    });

    it("hides a shared entry's links to the home's own types", async () => {
      const ada = expectStatus(
        await blog(`/api/content/authors/${world.entries.ada}?populate=featuredPages`),
        200,
      ).json<ItemBody>();
      expect(ada.data.featuredPages).toEqual([]);
      expect(namesOf(await blog('/api/content/authors?filters[featuredPages][$notNull]=true'))).toEqual([]);
      expect(namesOf(await blog('/api/content/authors?filters[featuredPages][$null]=true'))).toEqual([
        'Ada',
        'Bob',
      ]);
      // In the home the same link shows.
      const home = await world.token('default', fullReadGrants(world));
      const inHome = expectStatus(
        await world.get(`/api/content/authors/${world.entries.ada}`, bearer(home)),
        200,
      ).json<ItemBody>();
      expect(inHome.data.featuredPages).toEqual([world.entries.page]);
    });

    it("signs the home's private avatar only for a reader whose mask shows the field", async () => {
      const ada = expectStatus(await blog(`/api/content/authors/${world.entries.ada}`), 200).json<ItemBody>();
      const avatar = ada.data.avatar as { id: string; url: string; urlExpiresAt: string | null };
      expect(avatar.id).toBe(world.avatar.id);
      expect(avatar.urlExpiresAt).not.toBeNull();
      expect(namesOf(await blog(`/api/content/authors?filters[avatar][$notNull]=true`))).toEqual(['Ada']);
      expect(namesOf(await blog(`/api/content/authors?filters[avatar][$eq]=${world.avatar.id}`))).toEqual([
        'Ada',
      ]);

      const masked = expectStatus(
        await blog(`/api/content/authors/${world.entries.ada}`, tokens.masked),
        200,
      ).json<ItemBody>();
      expect(masked.data).not.toHaveProperty('avatar');
      expect(masked.data).not.toHaveProperty('bio');
      expect(masked.data.name).toBe('Ada');
    });

    it("applies the blog's anonymous role, and nothing on a workspace that binds none", async () => {
      const anonymous = expectStatus(await world.get('/api/content/authors?site=blog'), 200).json<ListBody>();
      expect(anonymous.data.map((entry) => entry.name).sort()).toEqual(['Ada', 'Bob']);
      expect(anonymous.data.every((entry) => !('bio' in entry) && !('avatar' in entry))).toBe(true);
      expect((await world.get('/api/content/authors?site=other')).statusCode).toBe(401);
    });

    it('serves a populate of 50 posts in as many statements as a read of the home’s own links', async () => {
      const { createEntry, publish, entries } = world;
      for (let index = 0; index < 50; index += 1) {
        const author = index % 2 === 0 ? entries.ada : entries.bob;
        const inBlog = await createEntry('post', { title: `Bulk ${index}`, author }, 'blog');
        await publish('post', inBlog, 'blog');
        const inHome = await createEntry('post', { title: `Bulk ${index}`, author }, 'default');
        await publish('post', inHome, 'default');
      }
      const home = await world.token('default', fullReadGrants(world));
      const url = '/api/content/posts?populate=author&pageSize=50&filters[title][$startsWith]=Bulk';
      const read = (token: string) => async () => {
        const response = await world.get(url, bearer(token));
        expect(expectStatus(response, 200).json<ListBody>().data).toHaveLength(50);
      };
      await read(tokens.full)();
      await read(home)();
      const fromBlog = await statementsOf(read(tokens.full));
      const fromHome = await statementsOf(read(home));
      // eslint-disable-next-line no-console -- the D12 evidence, printed for the report
      console.info(
        `populate of 50 posts: ${fromBlog.length} statements from the blog, ${fromHome.length} in the home`,
      );
      expect(fromBlog.length).toBe(fromHome.length);
      expect(fromBlog.length).toBeLessThan(10);
    });
  });

  describe('GraphQL', () => {
    it('reads shared entries at the root and through relations', async () => {
      const result = await graphql<{
        authors: { nodes: Array<{ name: string }> };
        posts: { nodes: Array<{ title: string; author: { name: string } | null }> };
        settings: { siteName: string };
      }>(
        world.testApp.app,
        '{ authors { nodes { name } } posts(filter: { title: { in: ["With Ada", "Draft author", "No author"] } }) { nodes { title author { name } } } settings { siteName } }',
        { headers: bearer(tokens.full) },
      );
      expect(result.body.errors).toBeUndefined();
      expect(result.body.data?.authors.nodes.map((node) => node.name).sort()).toEqual(['Ada', 'Bob']);
      const byTitle = new Map(result.body.data?.posts.nodes.map((node) => [node.title, node.author]));
      expect(byTitle.get('With Ada')).toEqual({ name: 'Ada' });
      expect(byTitle.get('Draft author')).toBeNull();
      expect(result.body.data?.settings.siteName).toBe('Home settings');
    });

    it('filters on a relation to shared entries with null and notNull', async () => {
      const titles = async (filter: string) => {
        const result = await graphql<{ posts: { nodes: Array<{ title: string }> } }>(
          world.testApp.app,
          `{ posts(filter: { and: [{ author: ${filter} }, { title: { in: ["With Ada", "Draft author", "No author"] } }] }) { nodes { title } } }`,
          { headers: bearer(tokens.full) },
        );
        expect(result.body.errors).toBeUndefined();
        return result.body.data?.posts.nodes.map((node) => node.title).sort();
      };
      expect(await titles('{ notNull: true }')).toEqual(['With Ada']);
      expect(await titles('{ null: true }')).toEqual(['Draft author', 'No author']);
    });
  });

  describe('interfaces', () => {
    it("reads an interface whose members mix the blog's own type and a homed one, each from its workspace", async () => {
      const label = { apiKey: 'label', label: 'Label', type: 'string', filterable: true };
      const created = await world.schema.post('/api/admin/interfaces', {
        definition: {
          kind: 'interface',
          apiKey: 'credit',
          pluralApiKey: 'credits',
          label: 'Credit',
          fields: [label],
        },
        scope: 'network',
      });
      expect(created.statusCode, created.body).toBe(201);
      const creditId = created.json<{ definitionId: string }>().definitionId;
      const member = (apiKey: string) =>
        createDefinition(
          world.schema,
          { kind: 'collection', apiKey, label: apiKey, implements: [creditId], fields: [label] },
          'models',
          'network',
        );
      const sponsor = await member('sponsor');
      const partner = await member('partner');
      const homeSponsor = await world.createEntry('sponsor', { label: 'Home sponsor' });
      await world.publish('sponsor', homeSponsor);
      await world.createEntry('sponsor', { label: 'Draft sponsor' });
      const blogPartner = await world.createEntry('partner', { label: 'Blog partner' }, 'blog');
      await world.publish('partner', blogPartner, 'blog');
      const homePartner = await world.createEntry('partner', { label: 'Home partner' });
      await world.publish('partner', homePartner);
      await world.setHome(sponsor.definition.id, PRIMARY_SITE_ID);
      const reader = await world.token('blog', [
        { action: 'read', modelId: sponsor.definition.id },
        { action: 'read', modelId: partner.definition.id },
      ]);
      const labels = async (query = '') =>
        expectStatus(await world.get(`/api/content/credits${query}`, bearer(reader)), 200)
          .json<ListBody>()
          .data.map((entry) => entry.label)
          .sort();
      expect(await labels()).toEqual(['Blog partner', 'Home sponsor']);
      expect(await labels('?filters[label][$eq]=Home%20sponsor')).toEqual(['Home sponsor']);
      expect(await labels('?filters[label][$eq]=Home%20partner')).toEqual([]);
      const one = await world.get(`/api/content/credits/${homeSponsor}`, bearer(reader));
      expect(expectStatus(one, 200).json<ItemBody>().data.label).toBe('Home sponsor');
      expect((await world.get(`/api/content/credits/${homePartner}`, bearer(reader))).statusCode).toBe(404);
    });
  });

  describe('admin reads in the reading workspace', () => {
    type AdminList = {
      items: Array<{ id: string; data: Entry; status: string; author: unknown }>;
      readOnly?: unknown;
    };
    type AdminEntry = { id: string; data: Entry; status: string; readOnly?: unknown; locales: unknown[] };
    const home = { siteId: PRIMARY_SITE_ID, key: 'default' };

    it("lists the home's published authors, read-only, naming the home", async () => {
      const list = expectStatus(
        await world.admin('GET', '/api/admin/content/author', undefined, 'blog'),
        200,
      ).json<AdminList>();
      expect(list.items.map((item) => item.data.name).sort()).toEqual(['Ada', 'Bob']);
      expect(list.items.every((item) => item.status === 'published' && item.author === null)).toBe(true);
      expect(list.readOnly).toMatchObject({ reason: 'sharedEntry', home });
    });

    it('gets one published author with delivery visibility of its links, and 404 for a draft-only one', async () => {
      const ada = expectStatus(
        await world.admin('GET', `/api/admin/content/author/${world.entries.ada}`, undefined, 'blog'),
        200,
      ).json<AdminEntry>();
      expect(ada.data.name).toBe('Ada');
      expect(ada.status).toBe('published');
      expect(ada.data.featuredPages).toEqual([]);
      expect(ada.readOnly).toMatchObject({ reason: 'sharedEntry', home });
      const draft = await world.admin(
        'GET',
        `/api/admin/content/author/${world.entries.draftOnly}`,
        undefined,
        'blog',
      );
      expect(draft.statusCode).toBe(404);
      // Every other per-entry route resolves the entry on the blog only.
      const revisions = await world.admin(
        'GET',
        `/api/admin/content/author/${world.entries.ada}/revisions`,
        undefined,
        'blog',
      );
      expect(revisions.statusCode).toBe(404);
    });

    it("names none of the home's history: no version counters, revision IDs, authors, or drafts", async () => {
      const ada = expectStatus(
        await world.admin('GET', `/api/admin/content/author/${world.entries.ada}`, undefined, 'blog'),
        200,
      ).json<AdminEntry & { version: number; revisionId: string; autosaved: boolean }>();
      expect(ada).toMatchObject({ version: 0, revisionId: '', autosaved: false });
      expect(ada.locales).toEqual([expect.objectContaining({ version: 0, status: 'published' })]);
      const list = expectStatus(
        await world.admin('GET', '/api/admin/content/author', undefined, 'blog'),
        200,
      ).json<{ items: Array<{ version: number }> }>();
      expect(list.items.map((item) => item.version)).toEqual([0, 0]);
    });

    it('refuses the author and status filters, which would probe who made the home’s entries', async () => {
      for (const query of [`author=${world.ownerId}`, 'status=draft', 'status=published']) {
        const refused = await world.admin('GET', `/api/admin/content/author?${query}`, undefined, 'blog');
        expect(refused.statusCode, query).toBe(400);
        expect(refused.json<{ error: { message: string } }>().error.message).toContain('shared content type');
      }
      // The blog's own types and the home keep both filters.
      expect(
        (await world.admin('GET', `/api/admin/content/post?author=${world.ownerId}`, undefined, 'blog'))
          .statusCode,
      ).toBe(200);
      const inHome = expectStatus(
        await world.admin('GET', `/api/admin/content/author?author=${world.ownerId}`),
        200,
      ).json<AdminList>();
      expect(inHome.items).toHaveLength(3);
    });

    it("shows the home's media in delivery's shape, signed only where the field is readable", async () => {
      const deliveryKeys = [
        'alt',
        'caption',
        'filename',
        'focalPoint',
        'height',
        'id',
        'mimeType',
        'sizeBytes',
        'url',
        'urlExpiresAt',
        'variants',
        'width',
      ];
      const ada = expectStatus(
        await world.admin('GET', `/api/admin/content/author/${world.entries.ada}`, undefined, 'blog'),
        200,
      ).json<AdminEntry>();
      const avatar = ada.data.avatar as Record<string, unknown>;
      expect(Object.keys(avatar).sort()).toEqual(deliveryKeys);
      expect(avatar.urlExpiresAt).not.toBeNull();
      const list = expectStatus(
        await world.admin('GET', '/api/admin/content/author', undefined, 'blog'),
        200,
      ).json<AdminList>();
      const listed = list.items.find((item) => item.id === world.entries.ada)?.data.avatar;
      expect(Object.keys(listed as object).sort()).toEqual(deliveryKeys);
      // REST and GraphQL delivery: the same shape.
      const delivered = expectStatus(
        await blog(`/api/content/authors/${world.entries.ada}`),
        200,
      ).json<ItemBody>();
      expect(Object.keys(delivered.data.avatar as object).sort()).toEqual(deliveryKeys);
      const result = await graphql<{ author: { avatar: { id: string; url: string } | null } | null }>(
        world.testApp.app,
        `{ author(id: "${world.entries.ada}") { avatar { id url } } }`,
        { headers: bearer(tokens.full) },
      );
      expect(result.body.errors).toBeUndefined();
      expect(result.body.data?.author?.avatar?.id).toBe(world.avatar.id);
      expect(typeof result.body.data?.author?.avatar?.url).toBe('string');
      // In the home the editor still sees the full asset.
      const inHome = expectStatus(
        await world.admin('GET', `/api/admin/content/author/${world.entries.ada}`),
        200,
      ).json<AdminEntry>();
      expect(inHome.data.avatar).toHaveProperty('createdBy');
    });

    it("leaves the blog's own lists and entries as they are", async () => {
      const list = expectStatus(
        await world.admin('GET', '/api/admin/content/post', undefined, 'blog'),
        200,
      ).json<AdminList>();
      expect(list.readOnly).toBeUndefined();
      const own = expectStatus(
        await world.admin('GET', `/api/admin/content/post/${posts.ada}`, undefined, 'blog'),
        200,
      ).json<AdminEntry>();
      expect(own.readOnly).toBeUndefined();
      expect(own.data.author).toBe(world.entries.ada);
    });

    it("counts the home's published authors in the blog's sidebar", async () => {
      const counts = expectStatus(
        await world.admin('GET', '/api/admin/content-counts', undefined, 'blog'),
        200,
      ).json<{
        counts: Array<{ modelKey: string; total: number }>;
      }>();
      const total = (key: string) => counts.counts.find((count) => count.modelKey === key)?.total;
      expect(total('author')).toBe(2);
      expect(total('settings')).toBe(1);
      expect(total('page')).toBe(0);
    });

    it("offers the home's published authors in the relation picker", async () => {
      const field = fieldIdOf(world.models.post, 'author');
      const targets = expectStatus(
        await world.admin('GET', `/api/admin/content-targets?field=${field}`, undefined, 'blog'),
        200,
      ).json<{ items: Array<{ id: string; title: string | null; status: string }> }>();
      expect(targets.items.map((item) => item.title).sort()).toEqual(['Ada', 'Bob']);
      expect(targets.items.every((item) => item.status === 'published')).toBe(true);
      const byIds = expectStatus(
        await world.admin(
          'GET',
          `/api/admin/content-targets?field=${field}&ids=${world.entries.ada},${world.entries.draftOnly}`,
          undefined,
          'blog',
        ),
        200,
      ).json<{ items: Array<{ id: string }> }>();
      expect(byIds.items.map((item) => item.id)).toEqual([world.entries.ada]);
    });
  });

  describe('preview in the reading workspace', () => {
    it("populates a post's draft with the home's published author only", async () => {
      await world.update('post', posts.ada, { title: 'With Ada (draft)' }, 'blog');
      const created = expectStatus(
        await world.admin(
          'POST',
          '/api/admin/preview/tokens',
          { modelKey: 'post', entryId: posts.ada },
          'blog',
        ),
        201,
      ).json<{ token: string }>();
      const preview = expectStatus(
        await world.get(`/api/preview/content/posts/${posts.ada}?populate=author`, bearer(created.token)),
        200,
      ).json<ItemBody>();
      expect(preview.data.title).toBe('With Ada (draft)');
      expect((preview.data.author as Entry).name).toBe('Ada');
    });
  });

  describe('pinned snapshots', () => {
    it("serves the home's state at the linked number, and keeps it after the home publishes again", async () => {
      const { entries } = world;
      const before = await world.linkReader();
      expect(namesOf(await blog(`/api/content/authors?snapshot=${before}`))).toEqual(['Ada', 'Bob']);

      await world.update('author', entries.bob, { name: 'Bob v2' });
      await world.publish('author', entries.bob);
      // Live reads see the home at once; the blog's pin moves only with a new linked number.
      expect(namesOf(await blog('/api/content/authors'))).toEqual(['Ada', 'Bob v2']);
      expect(namesOf(await blog(`/api/content/authors?snapshot=${before}`))).toEqual(['Ada', 'Bob']);
      const after = await world.linkReader();
      expect(namesOf(await blog(`/api/content/authors?snapshot=${after}`))).toEqual(['Ada', 'Bob v2']);

      await world.unpublish('author', entries.bob);
      expect(namesOf(await blog('/api/content/authors'))).toEqual(['Ada']);
      expect(namesOf(await blog(`/api/content/authors?snapshot=${before}`))).toEqual(['Ada', 'Bob']);
      expect(namesOf(await blog(`/api/content/authors?snapshot=${after}`))).toEqual(['Ada', 'Bob v2']);

      // Populate and GraphQL read the same pinned state.
      const pinned = expectStatus(
        await blog(`/api/content/posts/${posts.ada}?snapshot=${before}&populate=related`),
        200,
      ).json<ItemBody>();
      expect((pinned.data.related as Entry[]).map((entry) => entry.name)).toEqual(['Bob']);
      const gql = await graphql<{ authors: { nodes: Array<{ name: string }> } }>(
        world.testApp.app,
        `{ authors(snapshot: ${before}) { nodes { name } } }`,
        { headers: bearer(tokens.full) },
      );
      expect(gql.body.errors).toBeUndefined();
      expect(gql.body.data?.authors.nodes.map((node) => node.name).sort()).toEqual(['Ada', 'Bob']);
      await world.publish('author', entries.bob);
    });

    it('links every workspace from its first number: the blog from the home set, a new one from its creation', async () => {
      // The blog's first number is the fan-out's, linked when the home was set: shared entries from the start.
      expect(namesOf(await blog('/api/content/authors?snapshot=1'))).toEqual(['Ada', 'Bob']);
      // A workspace made later reads the home's entries from its first number on. (A number linked to no home
      // number reads nothing of a homed type: compile.homes.test.ts proves that mapping, which no API path can
      // reach now that every workspace is linked from its first number.)
      const live = namesOf(await blog('/api/content/authors'));
      const lateId = expectStatus(
        await world.admin('POST', '/api/admin/sites', { key: 'late', name: 'Late' }),
        201,
      ).json<{ id: string }>().id;
      const late = await world.token('late', fullReadGrants(world));
      const post = await world.createEntry('post', { title: 'Late post', author: world.entries.ada }, 'late');
      await world.publish('post', post, 'late');
      const latest = await world.currentSeq(lateId);
      for (const seq of [1, latest]) {
        expect(namesOf(await blog(`/api/content/authors?snapshot=${seq}`, late))).toEqual(live);
      }
      const pinned = expectStatus(
        await blog(`/api/content/posts/${post}?snapshot=${latest}&populate=author`, late),
        200,
      ).json<ItemBody>();
      expect((pinned.data.author as Entry).name).toBe('Ada');
    });

    it("reads a type homed after N from the reader's own log at N", async () => {
      const tag = await createDefinition(
        world.schema,
        {
          kind: 'collection',
          apiKey: 'tag',
          label: 'Tag',
          fields: [{ apiKey: 'label', label: 'Label', type: 'string' }],
        },
        'models',
        'network',
      );
      const reader = await world.token('blog', [{ action: 'read', modelId: tag.definition.id }]);
      const labels = async (query = '') =>
        expectStatus(await world.get(`/api/content/tags${query}`, bearer(reader)), 200)
          .json<ListBody>()
          .data.map((entry) => entry.label);
      const homeTag = await world.createEntry('tag', { label: 'Home tag' });
      await world.publish('tag', homeTag);
      const blogTag = await world.createEntry('tag', { label: 'Blog tag' }, 'blog');
      await world.publish('tag', blogTag, 'blog');
      const ownNumber = await world.currentSeq(world.blogId);
      expect(await labels(`?snapshot=${ownNumber}`)).toEqual(['Blog tag']);
      // The home route refuses while another workspace holds entries of the type: the blog deletes its tag.
      expectStatus(await world.admin('DELETE', `/api/admin/content/tag/${blogTag}`, undefined, 'blog'), 204);
      await world.setHome(tag.definition.id, PRIMARY_SITE_ID);
      const linked = await world.linkReader();
      expect(linked).toBeGreaterThan(ownNumber);

      expect(await labels()).toEqual(['Home tag']);
      expect(await labels(`?snapshot=${linked}`)).toEqual(['Home tag']);
      // At N the type was the blog's own: read from the blog's log, never the home's (whose tag was live then).
      // The blog's tag was deleted since, and a pinned read never shows an entry deleted since.
      expect(await labels(`?snapshot=${ownNumber}`)).toEqual([]);
      await world.setHome(tag.definition.id, null);
      expect(await labels()).toEqual([]);
    });

    it("reads a home entry deleted since a linked number as the home's own pinned read does", async () => {
      const homeReader = await world.token('default', fullReadGrants(world));
      const cy = await world.createEntry('author', { name: 'Cy' });
      await world.publish('author', cy);
      const withCy = await world.linkReader();
      expect(namesOf(await blog(`/api/content/authors?snapshot=${withCy}`))).toContain('Cy');
      const homeSeq = await sharedEntriesRepository.findLatestHomeSeq(
        world.blogId,
        PRIMARY_SITE_ID,
        database.current.db,
      );
      expect(
        namesOf(await world.get(`/api/content/authors?snapshot=${homeSeq}`, bearer(homeReader))),
      ).toContain('Cy');

      await world.unpublish('author', cy);
      expectStatus(await world.admin('DELETE', `/api/admin/content/author/${cy}`), 204);
      const after = await world.linkReader();
      expect(after).toBeGreaterThan(withCy);
      expect(namesOf(await blog(`/api/content/authors?snapshot=${after}`))).not.toContain('Cy');
      // At the earlier number the reader reads exactly what the home's own read at the linked number shows:
      // an entry deleted since is gone from every pinned read (it is gone from the home's too).
      const atHome = namesOf(await world.get(`/api/content/authors?snapshot=${homeSeq}`, bearer(homeReader)));
      expect(namesOf(await blog(`/api/content/authors?snapshot=${withCy}`))).toEqual(atHome);
      expect(atHome).not.toContain('Cy');
      expect((await blog(`/api/content/authors/${cy}?snapshot=${withCy}`)).statusCode).toBe(404);
    });
  });
  describe('schema lenses', () => {
    it("reads the home's entries in the shape of the blog client's schema version", async () => {
      const current = expectStatus(await blog('/api/snapshots/current'), 200).json<{
        schemaVersionToken: string;
      }>().schemaVersionToken;
      const { author } = world.models;
      const stored = expectStatus(
        await world.schema.get(`/api/admin/models/${author.definition.id}`),
        200,
      ).json<ModelBody>();
      const renamed = await world.schema.put(`/api/admin/models/${author.definition.id}`, {
        definition: {
          ...stored.definition,
          fields: stored.definition.fields.map((field) =>
            field.apiKey === 'name' ? { ...field, apiKey: 'fullName' } : field,
          ),
        },
        expectedVersion: stored.version,
        acknowledgeBreaking: true,
        acknowledgeDestructive: true,
      });
      expect(renamed.statusCode).toBe(200);
      await runContentSchemaJobs(database.current.db);

      const today = expectStatus(await blog('/api/content/authors'), 200).json<ListBody>();
      // Earlier tests rename Bob in the home, so compare against today's names rather than fixed ones.
      const names = today.data.map((entry) => entry.fullName).sort();
      expect(names).toContain('Ada');
      expect(names).toHaveLength(2);
      const lensed = expectStatus(
        await blog(`/api/content/authors?schemaVersion=${encodeURIComponent(current)}`),
        200,
      ).json<ListBody>();
      expect(lensed.data.map((entry) => entry.name).sort()).toEqual(names);
      expect(lensed.data.every((entry) => !('fullName' in entry))).toBe(true);
      const populated = expectStatus(
        await blog(
          `/api/content/posts/${posts.ada}?populate=author&schemaVersion=${encodeURIComponent(current)}`,
        ),
        200,
      ).json<ItemBody>();
      expect((populated.data.author as Entry).name).toBe('Ada');
    });
  });
});
