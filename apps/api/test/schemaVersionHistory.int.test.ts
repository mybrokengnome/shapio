import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setPublicGrants } from './helpers/appUsers.js';
import { createDefinition, createRole, expectStatus, type ModelBody } from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { graphql, GRAPHQL_ENV } from './helpers/graphql.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { useTestDatabase } from './helpers/testDatabase.js';

type Reader = {
  principalKey: string;
  tokenName?: string;
  pinned: boolean;
  reads: number;
  lastReadAt: string | null;
};
type History = {
  tracking: boolean;
  principals: Array<{ principalKey: string; schemaVersion: number; pinned: boolean }>;
  currentVersion: number;
  retentionDays: number;
  versions: Array<{ schemaVersion: number; current: boolean; lastReadAt: string | null; readers: Reader[] }>;
};

/**
 * Every schema version a workspace's requests were served at, per reader: two versions on one day both
 * count, pins count, unread pins are listed, and requests that name no version are not.
 */
describe('schema version history', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let admin: SchemaClient;
  let article: ModelBody;
  let readRole: string;
  let schemaId: string;
  let first: number;
  let second: number;

  const currentToken = async () =>
    String(
      expectStatus(await admin.get('/api/content/articles'), 200).headers['shapio-schema-version-current'],
    );
  const named = (version: number) => `${schemaId}:${version}`;
  const read = (url: string, token: string | null, version?: number) =>
    testApp.app.inject({
      method: 'GET',
      url,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(version !== undefined ? { 'shapio-schema-version': named(version) } : {}),
      },
    });
  const createToken = async (name: string, body: Record<string, unknown> = {}) =>
    expectStatus(await admin.post('/api/admin/tokens', { name, roleId: readRole, ...body }), 201).json<{
      token: string;
      apiToken: { id: string };
    }>();
  const history = async () => {
    await testApp.app.usage.flush();
    return expectStatus(await admin.get('/api/admin/usage/schema-versions'), 200).json<History>();
  };
  const versionsOf = (body: History, principalKey: string) =>
    body.versions.flatMap((version) =>
      version.readers
        .filter((reader) => reader.principalKey === principalKey)
        .map((reader) => ({ schemaVersion: version.schemaVersion, ...reader })),
    );

  beforeAll(async () => {
    testApp = await createTestApp(database.current, { schemaListen: false, env: GRAPHQL_ENV });
    admin = schemaClient(testApp.app, await createRoleToken(database.current.db));
    article = await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'article',
      pluralApiKey: 'articles',
      label: 'Article',
      fields: [{ apiKey: 'title', label: 'Title', type: 'string' }],
    });
    readRole = await createRole(database.current.db, 'delivery', [
      { action: 'read', modelId: article.definition.id },
    ]);
    const [id, version] = (await currentToken()).split(':');
    schemaId = id as string;
    first = Number(version);
    await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'author',
      label: 'Author',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
    });
    second = Number((await currentToken()).split(':')[1]);
  });
  afterAll(async () => {
    await testApp.app.close();
  });

  it('lists both versions one client used on the same day, newest first, and its latest in principals', async () => {
    const { token, apiToken } = await createToken('Two versions');
    expectStatus(await read('/api/content/articles', token, first), 200);
    expectStatus(await read('/api/content/articles', token, first), 200);
    expectStatus(await read('/api/content/articles', token, second), 200);
    const body = await history();
    const key = `token:${apiToken.id}`;
    expect(body.tracking).toBe(true);
    expect(body.currentVersion).toBe(second);
    expect(body.retentionDays).toBe(90);
    expect(versionsOf(body, key)).toEqual([
      expect.objectContaining({ schemaVersion: second, tokenName: 'Two versions', pinned: false, reads: 1 }),
      expect.objectContaining({ schemaVersion: first, tokenName: 'Two versions', pinned: false, reads: 2 }),
    ]);
    const versions = body.versions.map((version) => version.schemaVersion);
    expect(versions).toEqual([...versions].sort((a, b) => b - a));
    expect(body.versions.find((version) => version.schemaVersion === second)?.current).toBe(true);
    expect(body.versions.find((version) => version.schemaVersion === first)?.current).toBe(false);
    // `principals` still lists each reader once, at the version it is on now.
    expect(body.principals.filter((principal) => principal.principalKey === key)).toEqual([
      expect.objectContaining({ schemaVersion: second, pinned: false }),
    ]);
  });

  it('lists a pinned token at its pin, and an unread pinned token with no reads', async () => {
    const reading = await createToken('Pinned reader', { pinnedSchemaVersion: first });
    const unread = await createToken('Pinned, unread', { pinnedSchemaVersion: first });
    expectStatus(await read('/api/content/articles', reading.token), 200);
    const body = await history();
    expect(versionsOf(body, `token:${reading.apiToken.id}`)).toEqual([
      expect.objectContaining({ schemaVersion: first, pinned: true, reads: 1 }),
    ]);
    expect(versionsOf(body, `token:${unread.apiToken.id}`)).toEqual([
      {
        schemaVersion: first,
        principalKey: `token:${unread.apiToken.id}`,
        tokenName: 'Pinned, unread',
        pinned: true,
        reads: 0,
        lastReadAt: null,
      },
    ]);
  });

  it('records nothing for a request that names no version and has no pin', async () => {
    const { token, apiToken } = await createToken('Follows current');
    expectStatus(await read('/api/content/articles', token), 200);
    expect(versionsOf(await history(), `token:${apiToken.id}`)).toEqual([]);
  });

  it('lists anonymous callers by version, but never in principals', async () => {
    await setPublicGrants(database.current.db, [{ action: 'read', modelId: article.definition.id }]);
    expectStatus(await read('/api/content/articles', null, first), 200);
    await setPublicGrants(database.current.db, []);
    const body = await history();
    expect(versionsOf(body, 'anonymous')).toEqual([
      expect.objectContaining({ schemaVersion: first, reads: 1 }),
    ]);
    expect(body.principals.some((principal) => principal.principalKey === 'anonymous')).toBe(false);
  });

  it('counts draft reads, GraphQL and snapshot requests at the version they name', async () => {
    const draftsRole = await createRole(database.current.db, 'delivery', [
      { action: 'read', modelId: null },
      { action: 'readDrafts', modelId: null },
    ]);
    const drafts = await createToken('Drafts reader', { roleId: draftsRole });
    expectStatus(await read('/api/content/articles?publicationState=draft', drafts.token, first), 200);
    const { token, apiToken } = await createToken('Other surfaces');
    const query = await graphql(testApp.app, '{ articles { nodes { title } } }', {
      headers: { authorization: `Bearer ${token}`, 'shapio-schema-version': named(first) },
    });
    expect(query.statusCode, JSON.stringify(query.body)).toBe(200);
    expectStatus(await read('/api/snapshots/changes?from=0', token, first), 200);
    const body = await history();
    expect(versionsOf(body, `token:${drafts.apiToken.id}`)).toEqual([
      expect.objectContaining({ schemaVersion: first, reads: 1 }),
    ]);
    expect(versionsOf(body, `token:${apiToken.id}`)).toEqual([
      expect.objectContaining({ schemaVersion: first, reads: 2 }),
    ]);
  });

  it('needs tokens.manage', async () => {
    expect(
      (await testApp.app.inject({ method: 'GET', url: '/api/admin/usage/schema-versions' })).statusCode,
    ).toBe(401);
    const { token } = await createToken('Not an admin');
    expect(
      (
        await testApp.app.inject({
          method: 'GET',
          url: '/api/admin/usage/schema-versions',
          headers: { authorization: `Bearer ${token}` },
        })
      ).statusCode,
    ).toBe(403);
  });
});
