import { describe, expect, it } from 'vitest';
import * as migration from '../db/migrations/20261204120000_shared_entries.js';
import {
  SHARED_ENTRIES_CHANGED_EVENT,
  SHARED_ENTRIES_FAN_OUT_JOB,
  sharedEntriesFanOutJobKey,
} from './sharedEntries.js';

/** The migration keeps its own copies of the feature's names (a migration never changes once it ran). */
describe('shared entries constants', () => {
  it('match the migration', () => {
    expect(SHARED_ENTRIES_FAN_OUT_JOB).toBe(migration.FAN_OUT_JOB_TYPE);
    expect(SHARED_ENTRIES_CHANGED_EVENT).toBe(migration.CHANGED_EVENT);
  });

  it('key one fan-out job per home number', () => {
    expect(sharedEntriesFanOutJobKey('h', 7)).toBe('sharedEntries.fanOut:h:7');
  });
});
