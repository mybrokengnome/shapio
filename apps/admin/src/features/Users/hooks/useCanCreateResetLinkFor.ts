import type { AdminUser } from '@shapio/client';
import { useRoles } from '@/api/roles';
import { SYSTEM_ADMIN_ROLE_KEYS } from '@/constants/roles';
import { useIsOwner } from './useIsOwner';

/**
 * Whether the signed-in admin may create a password reset link for a user: only for active accounts, and
 * for an owner only when the signed-in admin is an owner too (the server checks again).
 */
export const useCanCreateResetLinkFor = () => {
  const isOwner = useIsOwner();
  const ownerRoleId = useRoles().data?.find((role) => role.key === SYSTEM_ADMIN_ROLE_KEYS.owner)?.id;
  return (user: AdminUser): boolean =>
    user.status === 'active' &&
    (isOwner || !user.assignments.some((assignment) => assignment.roleId === ownerRoleId));
};
