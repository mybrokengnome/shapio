// @vitest-environment jsdom
import '@/test/dom';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useResetLinkReveal } from './useResetLinkReveal';

const mocks = vi.hoisted(() => ({ issue: vi.fn() }));

vi.mock('@/api/users', () => ({
  useIssuePasswordResetLink: () => ({ mutateAsync: mocks.issue }),
}));

const USER = { id: 'u1', email: 'ada@example.com' };
const LINK = {
  resetUrl: 'https://cms.example.com/admin/reset-password#token=abc',
  expiresAt: '2026-12-16T13:00:00.000Z',
};

describe('useResetLinkReveal', () => {
  beforeEach(() => {
    mocks.issue.mockReset();
  });

  it('reveals the issued link with the email it is for, until dismissed', async () => {
    mocks.issue.mockResolvedValue(LINK);
    const { result } = renderHook(() => useResetLinkReveal());
    expect(result.current.revealed).toBeUndefined();
    await act(async () => {
      expect(await result.current.reveal(USER)).toBe(true);
    });
    expect(mocks.issue).toHaveBeenCalledWith('u1');
    expect(result.current.revealed).toEqual({ ...LINK, email: 'ada@example.com' });
    act(() => result.current.dismiss());
    expect(result.current.revealed).toBeUndefined();
  });

  it('reveals nothing when creating the link fails', async () => {
    mocks.issue.mockRejectedValue(new Error('Only owners can create reset links for owners'));
    const { result } = renderHook(() => useResetLinkReveal());
    await act(async () => {
      expect(await result.current.reveal(USER)).toBe(false);
    });
    expect(result.current.revealed).toBeUndefined();
  });
});
