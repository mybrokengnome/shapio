import { describe, expect, it } from 'vitest';
import { generationsNewestFirst } from './revisionGenerations.js';

describe('generationsNewestFirst', () => {
  it('puts every revision before its parent, across several chains', () => {
    const groups = generationsNewestFirst([
      { id: 'a1', parent_revision_id: null },
      { id: 'a3', parent_revision_id: 'a2' },
      { id: 'b1', parent_revision_id: null },
      { id: 'a2', parent_revision_id: 'a1' },
      { id: 'b2', parent_revision_id: 'b1' },
    ]);
    expect(groups).toEqual([['a3'], ['a2', 'b2'], ['a1', 'b1']]);
  });

  it('treats a revision whose parent is not listed as a root, and handles branches', () => {
    const groups = generationsNewestFirst([
      { id: 'x2', parent_revision_id: 'gone' },
      { id: 'x3', parent_revision_id: 'x2' },
      { id: 'x4', parent_revision_id: 'x2' },
    ]);
    expect(groups).toEqual([['x3', 'x4'], ['x2']]);
  });

  it('walks a long chain without recursion', () => {
    const revisions = Array.from({ length: 20_000 }, (_, index) => ({
      id: `r${index}`,
      parent_revision_id: index === 0 ? null : `r${index - 1}`,
    })).reverse();
    const groups = generationsNewestFirst(revisions);
    expect(groups).toHaveLength(20_000);
    expect(groups[0]).toEqual(['r19999']);
    expect(groups.at(-1)).toEqual(['r0']);
  });

  it('returns nothing for no revisions', () => {
    expect(generationsNewestFirst([])).toEqual([]);
  });
});
