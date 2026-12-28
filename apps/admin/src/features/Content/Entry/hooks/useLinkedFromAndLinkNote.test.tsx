// @vitest-environment jsdom
import '@/test/dom';
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useLinkedFromAndLinkNote } from './useLinkedFromAndLinkNote';

const mocks = vi.hoisted(() => ({
  home: null as { siteId: string } | null,
  referrers: vi.fn(),
}));

vi.mock('@/api/auth', () => ({ useMe: () => ({ data: { site: { id: 'here' } } }) }));
vi.mock('@/api/schema', () => ({
  useDefinitions: () => ({ data: [{ definition: { id: 'm-author' }, home: mocks.home }] }),
}));
vi.mock('@/api/sharedEntries', () => ({ useEntryReferrers: mocks.referrers }));

const query = (entries: number) => ({ data: { referrers: [], byModel: [], otherWorkspaces: { entries } } });

describe('useLinkedFromAndLinkNote', () => {
  beforeEach(() => {
    mocks.home = null;
    mocks.referrers.mockReset();
    mocks.referrers.mockReturnValue(query(0));
  });

  it('reads who links to a saved entry of this workspace, in the open locale', () => {
    const { result } = renderHook(() => useLinkedFromAndLinkNote('author', 'm-author', 'e1', 'fr'));
    expect(mocks.referrers).toHaveBeenCalledWith('author', 'e1', 'fr', true);
    expect(result.current.linkedFrom).toBeDefined();
    expect(result.current.linkNote).toBeUndefined();
  });

  it('sends nothing for a new entry', () => {
    const { result } = renderHook(() => useLinkedFromAndLinkNote('author', 'm-author', undefined, 'en'));
    expect(mocks.referrers).toHaveBeenCalledWith('author', undefined, 'en', false);
    expect(result.current.linkedFrom).toBeUndefined();
  });

  it('sends nothing for an entry homed in another workspace', () => {
    mocks.home = { siteId: 'elsewhere' };
    const { result } = renderHook(() => useLinkedFromAndLinkNote('author', 'm-author', 'e1', 'en'));
    expect(mocks.referrers).toHaveBeenCalledWith('author', 'e1', 'en', false);
    expect(result.current.linkedFrom).toBeUndefined();
  });

  it('notes links from other workspaces for a shared entry in its home, from the same read', () => {
    mocks.home = { siteId: 'here' };
    mocks.referrers.mockReturnValue(query(3));
    const { result } = renderHook(() => useLinkedFromAndLinkNote('author', 'm-author', 'e1', 'en'));
    expect(mocks.referrers).toHaveBeenCalledTimes(1);
    expect(result.current.linkNote).toBe('3 published entries in other workspaces link to this.');
  });
});
