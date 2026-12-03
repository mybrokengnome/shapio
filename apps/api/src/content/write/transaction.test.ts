import { describe, expect, it } from 'vitest';
import type { Database } from '../../db/index.js';
import type { ContentModel } from '../model.js';
import { runEntryWrite } from './transaction.js';

/** A database whose transactions fail with these error codes in turn, then commit. */
const databaseFailingWith = (codes: ReadonlyArray<string>) => {
  let attempts = 0;
  const database = {
    transaction: () => ({
      execute: () => {
        const code = codes[attempts];
        attempts += 1;
        return code === undefined
          ? Promise.resolve('written')
          : Promise.reject(Object.assign(new Error(`database error ${code}`), { code }));
      },
    }),
  } as unknown as Database;
  return { database, attempts: () => attempts };
};

const write = (database: Database) =>
  runEntryWrite(database, {} as ContentModel, 'site', [], () => Promise.resolve('unused'));

describe('runEntryWrite', () => {
  it('runs a write the database rolled back for a deadlock once more', async () => {
    const { database, attempts } = databaseFailingWith(['ER_LOCK_DEADLOCK']);
    await expect(write(database)).resolves.toBe('written');
    expect(attempts()).toBe(2);
  });

  it('gives up after one retry, and never retries other errors', async () => {
    const twice = databaseFailingWith(['40P01', '40P01']);
    await expect(write(twice.database)).rejects.toMatchObject({ code: '40P01' });
    expect(twice.attempts()).toBe(2);
    const timeout = databaseFailingWith(['ER_LOCK_WAIT_TIMEOUT']);
    await expect(write(timeout.database)).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' });
    expect(timeout.attempts()).toBe(1);
  });
});
