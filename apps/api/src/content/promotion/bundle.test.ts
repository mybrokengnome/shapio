import { describe, expect, it } from 'vitest';
import type { ChangeSetRow } from '../../repositories/changeSets.js';
import { exportableSeqOf, foldersFor } from './bundle.js';

const set = (overrides: Partial<ChangeSetRow>) =>
  ({ status: 'shipped', shipped_seq: '7', ...overrides }) as ChangeSetRow;

describe('exportableSeqOf', () => {
  it('returns the snapshot of a shipped set', () => {
    expect(exportableSeqOf(set({}))).toBe(7);
  });

  it.each(['open', 'scheduled', 'shipping', 'failed', 'discarded'])('refuses a %s set', (status) => {
    expect(() => exportableSeqOf(set({ status }))).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'PROMOTION_NOT_EXPORTABLE' }),
    );
  });

  it('refuses a set shipped before sets recorded their snapshot', () => {
    expect(() => exportableSeqOf(set({ shipped_seq: null }))).toThrow(
      expect.objectContaining({
        code: 'PROMOTION_NOT_EXPORTABLE',
        message: expect.stringContaining('snapshot') as unknown,
      }),
    );
  });
});

describe('foldersFor', () => {
  const folders = [
    { id: 'c', parent_id: 'b', name: 'C' },
    { id: 'b', parent_id: 'a', name: 'B' },
    { id: 'a', parent_id: null, name: 'A' },
    { id: 'x', parent_id: 'a', name: 'X' },
    { id: 'unused', parent_id: null, name: 'Unused' },
  ];

  it('lists the folders with every ancestor, parents first, each once', () => {
    expect(foldersFor(folders, ['c', 'x']).map((folder) => folder.id)).toEqual(['a', 'b', 'c', 'x']);
  });

  it('keeps the record shape of the bundle', () => {
    expect(foldersFor(folders, ['a'])).toEqual([{ type: 'mediaFolder', id: 'a', parentId: null, name: 'A' }]);
  });

  it('stops on a cycle and skips folders it does not know', () => {
    const cyclic = [
      { id: 'p', parent_id: 'q', name: 'P' },
      { id: 'q', parent_id: 'p', name: 'Q' },
    ];
    expect(foldersFor(cyclic, ['p']).map((folder) => folder.id)).toEqual(['q', 'p']);
    expect(foldersFor(folders, ['missing'])).toEqual([]);
  });
});
