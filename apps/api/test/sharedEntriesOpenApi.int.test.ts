import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRIMARY_SITE_ID } from '../src/constants/sites.js';
import { expectStatus } from './helpers/content.js';
import { createSharedWorld, type SharedWorld } from './helpers/sharedEntryReads.js';
import { useTestDatabase } from './helpers/testDatabase.js';

type OpenApi = { paths: Record<string, Record<string, unknown>> };

const WRITES = {
  '/api/admin/content/author': ['get', 'post'],
  '/api/admin/content/author/{id}': ['delete', 'get', 'put'],
  '/api/admin/content/author/{id}/publish': ['post'],
  '/api/admin/content/author/{id}/unpublish': ['post'],
};
const READS = {
  '/api/content/authors': ['get'],
  '/api/content/authors/{id}': ['get'],
  '/api/admin/content/author': ['get'],
  '/api/admin/content/author/{id}': ['get'],
};

/**
 * The OpenAPI document of a reading workspace lists a homed type's reads only (plan shared-content, D5), as
 * GraphQL drops its mutations there; the home's lists every route. The document is cached per workspace and
 * schema version, so setting or clearing a home (an activation) rebuilds it on the next request.
 */
describe('shared entries: the OpenAPI document', () => {
  const database = useTestDatabase();
  let world: SharedWorld;

  beforeAll(async () => {
    world = await createSharedWorld(database.current);
  });

  afterAll(async () => {
    await world.close();
  });

  /** The author routes of a workspace's document, each with its methods. */
  const authorRoutes = async (site?: string) => {
    const document = expectStatus(
      await world.admin('GET', '/api/docs/openapi.json', undefined, site),
      200,
    ).json<OpenApi>();
    return Object.fromEntries(
      Object.entries(document.paths)
        .filter(([path]) => /^\/api\/(admin\/)?content\/authors?(\/|$)/.test(path))
        .map(([path, operations]) => [path, Object.keys(operations).sort()]),
    );
  };

  it('lists only reads for the homed type in the reader, every route in the home, and all again once cleared', async () => {
    const { author } = world.models;
    expect(await authorRoutes('blog')).toEqual(READS);
    expect(await authorRoutes()).toEqual({ ...READS, ...WRITES });

    await world.setHome(author.definition.id, null);
    try {
      expect(await authorRoutes('blog')).toEqual({ ...READS, ...WRITES });
    } finally {
      await world.setHome(author.definition.id, PRIMARY_SITE_ID);
    }
    expect(await authorRoutes('blog')).toEqual(READS);
  });
});
