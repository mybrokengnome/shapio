import { EXPORT_ACTION } from '../constants/promotion.js';
import type { Principal } from '../permissions/types.js';
import * as adminRolesRepository from '../repositories/adminRoles.js';
import { createLru } from '../schema/lens/lru.js';

/**
 * An export-only principal (plan promotion §8, security review L3): an admin API token, or an admin, whose
 * roles hold `changes.export` and nothing else. Such a credential is what another instance stores to pull
 * change sets, so it may call `/api/admin/promotion-export/*` and nothing more (enforced centrally in
 * plugins/adminSession.ts). An admin's roles on every workspace count: the account is export-only only when
 * all of them are. A role with no grants (the owner role holds every right without rows) is not export-only.
 */
const CACHE_CAPACITY = 1000;

/** Role sets already decided, with the permissions version they were decided at. */
const decided = createLru<string, { permissionsVersion: number; exportOnly: boolean }>(CACHE_CAPACITY);

export const roleIdsOfPrincipal = (principal: Principal): readonly string[] => {
  switch (principal.kind) {
    case 'admin':
      return [...new Set(principal.assignments.map((assignment) => assignment.roleId))];
    case 'token':
      return principal.scope === 'admin' ? [principal.roleId] : [];
    default:
      return [];
  }
};

/** Whether `principal`'s roles hold `changes.export` and nothing else, as of `permissionsVersion`. */
export const isExportOnlyPrincipal = async (
  principal: Principal,
  permissionsVersion: number,
): Promise<boolean> => {
  const roleIds = roleIdsOfPrincipal(principal);
  if (roleIds.length === 0) {
    return false;
  }
  const key = [...roleIds].sort().join(',');
  const known = decided.get(key);
  if (known?.permissionsVersion === permissionsVersion) {
    return known.exportOnly;
  }
  const grants = await adminRolesRepository.listPermissionsForRoles(roleIds);
  const exportOnly = grants.length > 0 && grants.every((grant) => grant.action === EXPORT_ACTION);
  decided.set(key, { permissionsVersion, exportOnly });
  return exportOnly;
};
