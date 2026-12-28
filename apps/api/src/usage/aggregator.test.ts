import { describe, expect, it, vi } from 'vitest';
import { createUsageAggregator, type UsageBatch } from './aggregator.js';

const log = { error: vi.fn(), warn: vi.fn() };
const AT = new Date('2026-10-02T10:00:00Z');
const SITE = 'site-a';

const setup = (options: { maxKeys?: number; write?: (batch: UsageBatch) => Promise<void> } = {}) => {
  const batches: UsageBatch[] = [];
  let clock = AT;
  const aggregator = createUsageAggregator({
    write:
      options.write ??
      ((batch) => {
        batches.push(batch);
        return Promise.resolve();
      }),
    flushIntervalMs: 3_600_000,
    ...(options.maxKeys !== undefined ? { maxKeys: options.maxKeys } : {}),
    log,
    now: () => clock,
  });
  return { aggregator, batches, setClock: (at: Date) => (clock = at) };
};

describe('usage aggregator', () => {
  it('adds up reads per (day, model, path, principal, selection) and requests per (day, principal)', async () => {
    const { aggregator, batches, setClock } = setup();
    aggregator.recordFieldReads(SITE, 'token:a', 'm1', [{ path: 'f1', selection: 'explicit' }]);
    aggregator.recordFieldReads(SITE, 'token:a', 'm1', [
      { path: 'f1', selection: 'explicit' },
      { path: 'f2', selection: 'implicit' },
    ]);
    aggregator.recordRequest(SITE, 'token:a', null);
    setClock(new Date('2026-10-02T11:00:00Z'));
    aggregator.recordRequest(SITE, 'token:a', 41);
    aggregator.recordRequest(SITE, 'anonymous', null);
    await aggregator.flush();

    expect(batches).toHaveLength(1);
    const [batch] = batches;
    expect(batch?.fieldReads).toEqual([
      expect.objectContaining({ day: '2026-10-02', fieldPath: 'f1', reads: 2, selection: 'explicit' }),
      expect.objectContaining({ fieldPath: 'f2', reads: 1, selection: 'implicit' }),
    ]);
    expect(batch?.tokenReads).toEqual([
      expect.objectContaining({ principalKey: 'token:a', requests: 2, lastSnapshot: 41 }),
      expect.objectContaining({ principalKey: 'anonymous', requests: 1, lastSnapshot: null }),
    ]);
    expect(aggregator.size()).toBe(0);
    await aggregator.flush();
    expect(batches).toHaveLength(1);
  });

  it('records the schema version of the latest request, and clears it when the latest names none', async () => {
    const { aggregator, batches, setClock } = setup();
    aggregator.recordRequest(SITE, 'token:a', null, 40);
    setClock(new Date('2026-10-02T11:00:00Z'));
    aggregator.recordRequest(SITE, 'token:a', null, 42);
    // An earlier request flushed late does not overwrite the later one's version.
    setClock(new Date('2026-10-02T10:30:00Z'));
    aggregator.recordRequest(SITE, 'token:a', null, 40);
    setClock(new Date('2026-10-02T12:00:00Z'));
    aggregator.recordRequest(SITE, 'token:b', null, 42);
    setClock(new Date('2026-10-02T13:00:00Z'));
    aggregator.recordRequest(SITE, 'token:b', null);
    aggregator.recordRequest(SITE, 'anonymous', 7);
    await aggregator.flush();
    expect(batches[0]?.tokenReads).toEqual([
      expect.objectContaining({ principalKey: 'token:a', requests: 3, lastSchemaVersion: 42 }),
      expect.objectContaining({ principalKey: 'token:b', requests: 2, lastSchemaVersion: null }),
      expect.objectContaining({ principalKey: 'anonymous', lastSnapshot: 7, lastSchemaVersion: null }),
    ]);
  });

  it('counts every version a reader was served at, per (day, site, principal, version)', async () => {
    const { aggregator, batches, setClock } = setup();
    aggregator.recordRequest(SITE, 'token:a', null, 3);
    setClock(new Date('2026-10-02T11:00:00Z'));
    aggregator.recordRequest(SITE, 'token:a', null, 5);
    aggregator.recordRequest(SITE, 'token:a', null, 3);
    aggregator.recordRequest(SITE, 'token:a', null);
    aggregator.recordRequest(SITE, 'anonymous', null, 3);
    aggregator.recordRequest('site-b', 'app_users', null, 3);
    await aggregator.flush();
    expect(batches[0]?.schemaVersionReads).toEqual([
      {
        day: '2026-10-02',
        siteId: SITE,
        principalKey: 'token:a',
        schemaVersion: 3,
        reads: 2,
        lastReadAt: new Date('2026-10-02T11:00:00Z'),
      },
      expect.objectContaining({ principalKey: 'token:a', schemaVersion: 5, reads: 1 }),
      expect.objectContaining({ principalKey: 'anonymous', schemaVersion: 3, reads: 1 }),
      expect.objectContaining({ siteId: 'site-b', principalKey: 'app_users', schemaVersion: 3, reads: 1 }),
    ]);
    // Only an API token's version becomes its latest: the app-user and anonymous aggregates are no one client.
    expect(batches[0]?.tokenReads.map((row) => [row.principalKey, row.lastSchemaVersion])).toEqual([
      ['token:a', null],
      ['anonymous', null],
      ['app_users', null],
    ]);
  });

  it('counts a version-only read without a request, and nothing without a version', async () => {
    const { aggregator, batches } = setup();
    aggregator.recordSchemaVersionRead(SITE, 'token:a', 4);
    aggregator.recordSchemaVersionRead(SITE, 'token:a', 4);
    aggregator.recordSchemaVersionRead(SITE, 'token:a', null);
    await aggregator.flush();
    expect(batches[0]?.tokenReads).toEqual([]);
    expect(batches[0]?.schemaVersionReads).toEqual([
      expect.objectContaining({ principalKey: 'token:a', schemaVersion: 4, reads: 2 }),
    ]);
  });

  it('keeps sites apart: the same principal and field on two sites are two counters', async () => {
    const { aggregator, batches } = setup();
    aggregator.recordFieldReads(SITE, 'anonymous', 'm1', [{ path: 'f1', selection: 'explicit' }]);
    aggregator.recordFieldReads('site-b', 'anonymous', 'm1', [{ path: 'f1', selection: 'explicit' }]);
    aggregator.recordRequest(SITE, 'anonymous', null);
    aggregator.recordRequest('site-b', 'anonymous', null);
    await aggregator.flush();
    expect(batches[0]?.fieldReads.map((row) => [row.siteId, row.reads])).toEqual([
      [SITE, 1],
      ['site-b', 1],
    ]);
    expect(batches[0]?.tokenReads.map((row) => row.siteId)).toEqual([SITE, 'site-b']);
  });

  it('buckets by UTC day', async () => {
    const { aggregator, batches, setClock } = setup();
    setClock(new Date('2026-10-01T23:59:59Z'));
    aggregator.recordFieldReads(SITE, 'anonymous', 'm1', [{ path: 'f1', selection: 'explicit' }]);
    setClock(new Date('2026-10-02T00:00:01Z'));
    aggregator.recordFieldReads(SITE, 'anonymous', 'm1', [{ path: 'f1', selection: 'explicit' }]);
    await aggregator.flush();
    expect(batches[0]?.fieldReads.map((row) => row.day)).toEqual(['2026-10-01', '2026-10-02']);
  });

  it('flushes early when it reaches the key cap', async () => {
    const { aggregator, batches } = setup({ maxKeys: 3 });
    aggregator.recordFieldReads(SITE, 'anonymous', 'm1', [
      { path: 'a', selection: 'explicit' },
      { path: 'b', selection: 'explicit' },
    ]);
    expect(batches).toHaveLength(0);
    aggregator.recordRequest(SITE, 'anonymous', null);
    aggregator.recordRequest(SITE, 'token:x', null);
    await vi.waitFor(() => expect(batches).toHaveLength(1));
    expect(batches[0]?.fieldReads).toHaveLength(2);
  });

  it('keeps counters after a failed flush and writes them with the next one', async () => {
    let fail = true;
    const written: UsageBatch[] = [];
    const { aggregator } = setup({
      write: (batch) => {
        if (fail) {
          return Promise.reject(new Error('database down'));
        }
        written.push(batch);
        return Promise.resolve();
      },
    });
    aggregator.recordFieldReads(SITE, 'anonymous', 'm1', [{ path: 'a', selection: 'explicit' }]);
    aggregator.recordSchemaVersionRead(SITE, 'anonymous', 2);
    await aggregator.flush();
    expect(log.warn).toHaveBeenCalled();
    aggregator.recordFieldReads(SITE, 'anonymous', 'm1', [{ path: 'a', selection: 'explicit' }]);
    aggregator.recordSchemaVersionRead(SITE, 'anonymous', 2);
    fail = false;
    await aggregator.flush();
    expect(written[0]?.fieldReads).toEqual([expect.objectContaining({ fieldPath: 'a', reads: 2 })]);
    expect(written[0]?.schemaVersionReads).toEqual([expect.objectContaining({ schemaVersion: 2, reads: 2 })]);
  });

  it('writes what is left on close', async () => {
    const { aggregator, batches } = setup();
    aggregator.recordRequest(SITE, 'app_users', null);
    await aggregator.close();
    expect(batches[0]?.tokenReads).toEqual([
      expect.objectContaining({ principalKey: 'app_users', requests: 1 }),
    ]);
  });
});
