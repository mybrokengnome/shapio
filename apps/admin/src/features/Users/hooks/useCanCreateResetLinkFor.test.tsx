// @vitest-environment jsdom
import '@/test/dom';
import type { AdminUser } from '@shapio/client';
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCanCreateResetLinkFor } from './useCanCreateResetLinkFor';

const mocks = vi.hoisted(() => ({ isOwner: false }));

vi.mock('./useIsOwner', () => ({ useIsOwner: () => mocks.isOwner }));
vi.mock('@/api/roles', () => ({
  useRoles: () => ({
    data: [
      { id: 'owner-role', key: 'owner', kind: 'admin' },
      { id: 'editor-role', key: 'editor', kind: 'admin' },
    ],
  }),
}));

const userWith = (roleId: string, status: AdminUser['status'] = 'active') =>
  ({ id: 'u1', email: 'ada@example.com', status, assignments: [{ roleId, siteId: null }] }) as AdminUser;

const canCreate = (user: AdminUser) => renderHook(() => useCanCreateResetLinkFor()).result.current(user);

describe('useCanCreateResetLinkFor', () => {
  beforeEach(() => {
    mocks.isOwner = false;
  });

  it('allows active users and refuses disabled ones', () => {
    expect(canCreate(userWith('editor-role'))).toBe(true);
    expect(canCreate(userWith('editor-role', 'disabled'))).toBe(false);
  });

  it('allows an owner target only when the viewer is an owner', () => {
    expect(canCreate(userWith('owner-role'))).toBe(false);
    mocks.isOwner = true;
    expect(canCreate(userWith('owner-role'))).toBe(true);
    expect(canCreate(userWith('owner-role', 'disabled'))).toBe(false);
  });
});
