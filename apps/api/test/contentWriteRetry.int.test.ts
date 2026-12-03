import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { LifecycleEvent } from '../src/content/hooks.js';
import { createDefinition, expectStatus, runContentSchemaJobs, type EntryBody } from './helpers/content.js';
import { createTestApp, type TestApp } from './helpers/createTestApp.js';
import { createRoleToken, schemaClient, type SchemaClient } from './helpers/schemaAdmin.js';
import { useTestDatabase } from './helpers/testDatabase.js';

/** The error a database reports when it broke a deadlock by rolling this transaction back (MySQL's code). */
const deadlock = () =>
  Object.assign(new Error('Deadlock found when trying to get lock'), { code: 'ER_LOCK_DEADLOCK' });

/**
 * A content write the database rolls back for a deadlock runs once more on the server (`runEntryWrite`), unless
 * a project `before*` hook ran in it: that hook may act outside the transaction, so it never runs twice for one
 * request, and the caller gets the 409 to send again instead. The deadlock is forced by an `after*` hook (inside
 * the transaction) that fails the first attempt with the database's deadlock error.
 */
describe('a content write that loses a deadlock', () => {
  const database = useTestDatabase();
  let testApp: TestApp;
  let admin: SchemaClient;
  const stops: Array<() => void> = [];

  const on = (event: LifecycleEvent, hook: () => void) => {
    stops.push(testApp.app.contentHooks.on(event, hook));
  };
  /** An `afterUpdate` hook that fails the first update it sees with a deadlock. */
  const deadlockOnce = () => {
    let thrown = false;
    on('afterUpdate', () => {
      if (!thrown) {
        thrown = true;
        throw deadlock();
      }
    });
  };
  const revisionsOf = async (entryId: string) =>
    (
      await database.current.db
        .selectFrom('content_revisions')
        .select('id')
        .where('entry_id', '=', entryId)
        .execute()
    ).length;

  beforeAll(async () => {
    testApp = await createTestApp(database.current, { schemaListen: false });
    admin = schemaClient(testApp.app, await createRoleToken(database.current.db));
    await createDefinition(admin, {
      kind: 'collection',
      apiKey: 'memo',
      label: 'Memo',
      fields: [{ apiKey: 'title', label: 'Title', type: 'string' }],
    });
    await runContentSchemaJobs(database.current.db);
  });

  afterEach(() => {
    stops.splice(0).forEach((stop) => stop());
  });

  afterAll(async () => {
    await testApp.app.close();
  });

  const createMemo = async () =>
    expectStatus(
      await admin.post('/api/admin/content/memo', { data: { title: 'First' } }),
      201,
    ).json<EntryBody>();
  const update = (memo: EntryBody) =>
    admin.put(`/api/admin/content/memo/${memo.id}`, {
      expectedVersion: memo.version,
      data: { title: 'Second' },
    });

  it('runs once more and is written once when no before hook ran', async () => {
    const memo = await createMemo();
    const before = await revisionsOf(memo.id);
    deadlockOnce();
    const updated = expectStatus(await update(memo), 200).json<EntryBody>();
    expect(updated).toMatchObject({ version: memo.version + 1, data: { title: 'Second' } });
    expect(await revisionsOf(memo.id)).toBe(before + 1);
  });

  it('never runs a before hook twice: the caller gets a 409 to send again, and nothing is written', async () => {
    const memo = await createMemo();
    const before = await revisionsOf(memo.id);
    let calls = 0;
    on('beforeUpdate', () => {
      calls += 1;
    });
    deadlockOnce();
    const refused = await update(memo);
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ error: { code: string; message: string } }>().error).toEqual({
      code: 'LOCK_CONFLICT',
      message: 'Someone else was saving at the same time. Try again.',
    });
    expect(calls).toBe(1);
    expect(await revisionsOf(memo.id)).toBe(before);
    // Sent again, it goes through (the hook runs for the new request).
    expectStatus(await update(memo), 200);
    expect(calls).toBe(2);
  });
});
