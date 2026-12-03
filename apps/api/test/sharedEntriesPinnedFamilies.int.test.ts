import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRIMARY_SITE_ID } from '../src/constants/sites.js';
import {
  createSharedDefinition,
  expectStatus,
  runContentSchemaJobs,
  type ModelBody,
} from './helpers/content.js';
import { graphql } from './helpers/graphql.js';
import { bearer, createSharedWorld, type SharedWorld } from './helpers/sharedEntryReads.js';
import { useTestDatabase } from './helpers/testDatabase.js';

type ChangesBody = { items: Array<{ id: string; modelKey: string; locales: Array<{ change: string }> }> };
type ListBody = { data: Array<{ id: string }> };
type GraphqlChanges = { _changes: { nodes: Array<{ id: string; modelKey: string }> } };

/**
 * Pinned reads and the snapshot diff of a reading workspace place each type where its family was at the
 * number's schema version, never where today's family puts it (plan shared-content, D3): a type that joined a
 * homed family later never lists the home's earlier entries, a type that left one still reads its home rows
 * at the old number, and a kind moved between homed families reads its former home's.
 */
describe('shared entries: pinned reads and the diff use the families of their version', () => {
  const database = useTestDatabase();
  let world: SharedWorld;

  beforeAll(async () => {
    world = await createSharedWorld(database.current);
  });

  afterAll(async () => {
    await world.close();
  });

  const db = () => database.current.db;
  const collection = (apiKey: string, extra: Record<string, unknown> = {}) =>
    createSharedDefinition(world.schema, {
      kind: 'collection',
      apiKey,
      label: apiKey,
      fields: [{ apiKey: `${apiKey}Note`, label: 'Note', type: 'string' }],
      ...extra,
    });
  const getModel = async (id: string) =>
    expectStatus(await world.admin('GET', `/api/admin/models/${id}`), 200).json<ModelBody>();
  /** Re-parents a type (`extends`; undefined: none) and runs the job the change starts. */
  const reparent = async (model: ModelBody, parentId: string | undefined) => {
    const current = await getModel(model.definition.id);
    const { extends: _parent, ...definition } = current.definition;
    const response = await world.admin('PUT', `/api/admin/models/${model.definition.id}`, {
      definition: parentId === undefined ? definition : { ...definition, extends: parentId },
      expectedVersion: current.version,
      acknowledgeBreaking: true,
      acknowledgeDestructive: true,
    });
    expect([200, 202]).toContain(response.statusCode);
    await runContentSchemaJobs(db());
    await world.runJobs();
    expect((await getModel(model.definition.id)).definition.extends).toBe(parentId);
  };
  const published = async (modelKey: string, data: Record<string, unknown>) => {
    const id = await world.createEntry(modelKey, data);
    await world.publish(modelKey, id);
    return id;
  };
  const changes = async (token: string, to: number) =>
    expectStatus(
      await world.get(`/api/snapshots/changes?from=0&to=${to}&limit=500`, bearer(token)),
      200,
    ).json<ChangesBody>().items;
  const graphqlChanges = async (token: string, to: number) => {
    const result = await graphql<GraphqlChanges>(
      world.testApp.app,
      `{ _changes(from: 0, to: ${to}, first: 500) { nodes { id modelKey } } }`,
      { headers: bearer(token) },
    );
    expect(result.body.errors).toBeUndefined();
    return result.body.data?._changes.nodes ?? [];
  };

  it('never lists a home entry of a type that joined the homed family after the number', async () => {
    const { author } = world.models;
    const jot = await collection('jot', { pluralApiKey: 'jots' });
    await runContentSchemaJobs(db());
    // Not homed: the home's own entry.
    const x = await published('jot', { jotNote: 'In the home only' });
    // A change to a shared author links the blog to a home number in which X is live.
    await published('author', { name: 'Linker' });
    const n = await world.linkReader();
    expectStatus(await world.admin('DELETE', `/api/admin/content/jot/${x}`), 204);
    await reparent(jot, author.definition.id);

    const token = await world.token('blog', [
      { action: 'read', modelId: jot.definition.id },
      { action: 'read', modelId: author.definition.id },
    ]);
    expect((await changes(token, n)).map((item) => item.id)).not.toContain(x);
    expect((await graphqlChanges(token, n)).map((node) => node.id)).not.toContain(x);
    expect(
      expectStatus(await world.get(`/api/content/authors/jots?snapshot=${n}`, bearer(token)), 200)
        .json<ListBody>()
        .data.map((entry) => entry.id),
    ).toEqual([]);
  });

  it('still reads, at an old number, the home rows of a type that has left the homed family', async () => {
    const { author } = world.models;
    const memo = await collection('memo', { pluralApiKey: 'memos', extends: author.definition.id });
    await runContentSchemaJobs(db());
    await world.runJobs();
    const m = await published('memo', { memoNote: 'Homed then' });
    const n = await world.linkReader();
    const token = await world.token('blog', [{ action: 'read', modelId: memo.definition.id }]);
    const pinnedThen = expectStatus(
      await world.get(`/api/content/authors/memos?snapshot=${n}`, bearer(token)),
      200,
    ).json<ListBody>();
    expect(pinnedThen.data.map((entry) => entry.id)).toEqual([m]);

    // Leaving the family needs the home cleared first; the home is set again afterwards.
    await world.setHome(author.definition.id, null);
    await reparent(memo, undefined);
    await world.setHome(author.definition.id, PRIMARY_SITE_ID);

    const pinnedNow = expectStatus(
      await world.get(`/api/content/memos?snapshot=${n}`, bearer(token)),
      200,
    ).json<ListBody>();
    expect(pinnedNow.data.map((entry) => entry.id)).toEqual([m]);
    expect((await changes(token, n)).map((item) => item.id)).toContain(m);
    expect((await graphqlChanges(token, n)).map((node) => node.id)).toContain(m);
  });

  it('lists a kind moved between two homed families from the home it had at the number', async () => {
    const { author } = world.models;
    const speaker = await collection('speaker', { pluralApiKey: 'speakers' });
    await runContentSchemaJobs(db());
    await world.setHome(speaker.definition.id, world.otherId);
    const quip = await collection('quip', { pluralApiKey: 'quips', extends: author.definition.id });
    await runContentSchemaJobs(db());
    await world.runJobs();
    const q = await published('quip', { quipNote: 'In the first home' });
    const n = await world.linkReader();
    const token = await world.token('blog', [
      { action: 'read', modelId: quip.definition.id },
      { action: 'read', modelId: speaker.definition.id },
    ]);
    expect((await changes(token, n)).map((item) => item.id)).toContain(q);

    // Empty now (the entry is deleted in the first home), the kind moves to the family homed elsewhere.
    expectStatus(await world.admin('DELETE', `/api/admin/content/quip/${q}`), 204);
    await reparent(quip, speaker.definition.id);

    // At N it was the first home's: its entry stays in the diff, as the first home's log had it.
    expect((await changes(token, n)).map((item) => item.id)).toContain(q);
    expect((await graphqlChanges(token, n)).map((node) => node.id)).toContain(q);
  });
});
