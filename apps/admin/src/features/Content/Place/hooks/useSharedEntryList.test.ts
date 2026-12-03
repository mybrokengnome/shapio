import { describe, expect, it, vi } from 'vitest';
import { useSharedEntryList } from './useSharedEntryList';

const mocks = vi.hoisted(() => ({ useEntryList: vi.fn() }));
vi.mock('@/api/content', () => ({ useEntryList: mocks.useEntryList }));

describe('useSharedEntryList', () => {
  it('never sends the status and author filters the home answer refuses', () => {
    useSharedEntryList('author', { status: 'draft', author: 'me', q: 'ada', page: 2 } as never);
    expect(mocks.useEntryList).toHaveBeenCalledWith('author', { q: 'ada', page: 2 });
  });
});
