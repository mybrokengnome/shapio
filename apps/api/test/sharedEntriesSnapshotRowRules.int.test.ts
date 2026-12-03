import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SITE_HEADER } from '../src/constants/sites.js';
import { APP_ROLE_IDS } from '../src/permissions/appRoles.js';
import { createAdmin, login, nextTestIp } from './helpers/adminIdentity.js';
import { APP_PASSWORD, createAppRole, type AppSessionBody } from './helpers/appUsers.js';
import { createRole, expectStatus, type GrantSpec } from './helpers/content.js';
import { graphql } from './helpers/graphql.js';
import { bearer, createSharedWorld, fullReadGrants, type SharedWorld } from './helpers/sharedEntryReads.js';
import { useTestDatabase } from './helpers/testDatabase.js';

type ChangesBody = {
  items: Array<{
    id: string;
    modelKey: string;
    title: string | null;
    locales: Array<{ locale: string; change: string; revisionId: string | null }>;
  }>;
};
type GraphqlChanges = { _changes: { nodes: Array<{ id: string; modelKey: string }> } };

const CHANGES_QUERY = '{ _changes(from: 0) { nodes { id modelKey } } }';

/**
 * "Own entries" row rules on the snapshot diff of a reading workspace (plan shared-content, D3 and D5): the
 * changes API (REST and GraphQL `_changes`) and restore judge the workspace's own rows under the caller's row
 * rules, and the home's rows as a principal that owns nothing there, as the content reads do. The home's
 * revision IDs are never named to the reader.
 */
describe('shared entries: row rules on the snapshot diff', () => {
  const database = useTestDatabase();
  let world: SharedWorld;
  let ownPost = '';

  beforeAll(async () => {
    world = await createSharedWorld(database.current);
    ownPost = await world.createEntry('post', { title: 'Blog post' }, 'blog');
    await world.publish('post', ownPost, 'blog');
    await world.linkReader();
  });

  afterAll(async () => {
    await world.close();
  });

  /** An admin whose only role is these grants (admin users are instance-wide), as a session. */
  const adminWith = async (grants: readonly GrantSpec[]) => {
    const roleId = await createRole(database.current.db, 'admin', grants);
    const role = await database.current.db
      .selectFrom('admin_roles')
      .select('key')
      .where('id', '=', roleId)
      .executeTakeFirstOrThrow();
    const session = await login(
      world.testApp.app,
      await createAdmin(database.current.db, { roleKeys: [role.key] }),
    );
    const as = (method: 'GET' | 'POST', url: string, payload?: object, site?: string) =>
      world.testApp.app.inject({
        method,
        url,
        headers: { ...session.headers, ...(site ? { [SITE_HEADER]: site } : {}) },
        ...(payload ? { payload } : {}),
      });
    return { as, headers: session.headers };
  };

  it('an admin with "own entries" read sees their home entry in the home’s diff, never in the reader’s', async () => {
    const { author, post } = world.models;
    const { as, headers } = await adminWith([
      { action: 'read', modelId: author.definition.id, condition: 'ownedByPrincipal' },
      { action: 'read', modelId: post.definition.id, condition: 'ownedByPrincipal' },
      { action: 'create', modelId: author.definition.id },
      { action: 'create', modelId: post.definition.id },
      { action: 'publish', modelId: author.definition.id },
      { action: 'publish', modelId: post.definition.id },
      { action: 'changes.manage' as GrantSpec['action'], modelId: null },
    ]);
    const restoreFrom = await world.currentSeq(world.blogId);
    const mine = expectStatus(
      await as('POST', '/api/admin/content/author', {
        locale: 'en',
        data: { name: 'Mine', bio: 'Mine bio' },
      }),
      201,
    ).json<{ id: string }>().id;
    expectStatus(await as('POST', `/api/admin/content/author/${mine}/publish`, { locales: ['en'] }), 200);
    const minePost = expectStatus(
      await as('POST', '/api/admin/content/post', { locale: 'en', data: { title: 'My post' } }, 'blog'),
      201,
    ).json<{ id: string }>().id;
    expectStatus(
      await as('POST', `/api/admin/content/post/${minePost}/publish`, { locales: ['en'] }, 'blog'),
      200,
    );
    await world.linkReader();
    try {
      // In the home the rule holds on the home's own rows, revision included.
      const inHome = expectStatus(await as('GET', '/api/snapshots/changes?from=0'), 200).json<ChangesBody>();
      const homeItem = inHome.items.find((item) => item.id === mine);
      expect(homeItem?.title).toBe('Mine');
      expect(homeItem?.locales[0]?.revisionId).toEqual(expect.any(String));

      // In the blog it matches no home row; the blog's own rows still follow it.
      const inBlog = expectStatus(
        await as('GET', '/api/snapshots/changes?from=0', undefined, 'blog'),
        200,
      ).json<ChangesBody>();
      expect(inBlog.items.map((item) => item.id)).toEqual([minePost]);
      const viaGraphql = await graphql<GraphqlChanges>(world.testApp.app, CHANGES_QUERY, {
        headers: { ...headers, [SITE_HEADER]: 'blog' },
      });
      expect(viaGraphql.body.errors).toBeUndefined();
      expect(viaGraphql.body.data?._changes.nodes.map((node) => node.id)).toEqual([minePost]);

      // A restore in the blog by the same admin does not name the home entry either.
      const restore = expectStatus(
        await as('POST', `/api/admin/snapshots/${restoreFrom}/restore`, {}, 'blog'),
        201,
      ).json<{ id: string }>();
      const review = expectStatus(
        await world.admin('GET', `/api/admin/change-sets/${restore.id}/review`, undefined, 'blog'),
        200,
      ).json<{ notRestorable: Array<{ entryId: string }> }>();
      expect(review.notRestorable.map((item) => item.entryId)).not.toContain(mine);
      expect(review.notRestorable).toEqual([]);
    } finally {
      await world.unpublish('author', mine);
      expectStatus(await world.admin('DELETE', `/api/admin/content/author/${mine}`), 204);
      await world.linkReader();
    }
  });

  it('an app user of the reader matches no home row, and still matches their own rows there', async () => {
    const { author, post } = world.models;
    const { db } = database.current;
    const role = await createAppRole(db, [
      { action: 'read', modelId: author.definition.id, condition: 'ownedByPrincipal' },
      { action: 'read', modelId: post.definition.id, condition: 'ownedByPrincipal' },
    ]);
    expectStatus(
      await world.admin('PUT', `/api/admin/sites/${world.blogId}/app-roles`, {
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
        payload: { email: 'diff-owner@example.com', password: APP_PASSWORD, name: 'Diff owner' },
      }),
      201,
    ).json<{ session: AppSessionBody }>().session;
    // No API path lets a blog user own a home entry; the column is set by hand so the rule has a row to match.
    for (const id of [world.entries.bob, ownPost]) {
      await db
        .updateTable('entries')
        .set({ owner_app_user_id: session.user.id })
        .where('id', '=', id)
        .execute();
    }
    try {
      const headers = { ...bearer(session.accessToken), [SITE_HEADER]: 'blog' };
      const listed = expectStatus(
        await world.get('/api/snapshots/changes?from=0', headers),
        200,
      ).json<ChangesBody>();
      expect(listed.items.map((item) => item.id)).toEqual([ownPost]);
      const viaGraphql = await graphql<GraphqlChanges>(world.testApp.app, CHANGES_QUERY, { headers });
      expect(viaGraphql.body.errors).toBeUndefined();
      expect(viaGraphql.body.data?._changes.nodes.map((node) => node.id)).toEqual([ownPost]);
    } finally {
      for (const id of [world.entries.bob, ownPost]) {
        await db.updateTable('entries').set({ owner_app_user_id: null }).where('id', '=', id).execute();
      }
      expectStatus(
        await world.admin('PUT', `/api/admin/sites/${world.blogId}/app-roles`, {
          public: [APP_ROLE_IDS.public],
          authenticated: [],
        }),
        200,
      );
    }
  });

  it('names no revision of a home entry to the reader, and its own entries’ revisions as before', async () => {
    const token = await world.token('blog', fullReadGrants(world));
    const listed = expectStatus(
      await world.get('/api/snapshots/changes?from=0', bearer(token)),
      200,
    ).json<ChangesBody>();
    const authors = listed.items.filter((item) => item.modelKey === 'author');
    expect(authors.map((item) => item.id)).toContain(world.entries.ada);
    for (const item of authors) {
      expect(item.locales.map((locale) => locale.revisionId)).toEqual(item.locales.map(() => null));
    }
    const own = listed.items.find((item) => item.id === ownPost);
    expect(own?.locales[0]?.revisionId).toEqual(expect.any(String));
  });
});
