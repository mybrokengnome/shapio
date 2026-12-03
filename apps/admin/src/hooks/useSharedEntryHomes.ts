import type { DefinitionHome } from '@shapio/client';
import { useCallback, useMemo } from 'react';
import { useMe } from '@/api/auth';
import { useDefinitions } from '@/api/schema';

/** A content type's home workspace, when it is not this one (plan shared-content, D10). */
export type SharedEntryHome = NonNullable<DefinitionHome> & {
  /** The admin holds a role there, so a link can open the entries in it. */
  canOpen: boolean;
};

/**
 * The home of every content type whose entries live in another workspace, by stable ID and by API ID. A type
 * homed here, or without a home, has none: its entries are this workspace's own. A kind carries its root's
 * home, so every member of a family answers the same. Read from the registry the admin already holds.
 */
export const useSharedEntryHomes = () => {
  const me = useMe().data;
  const { data: models } = useDefinitions('model');
  const { byId, byKey } = useMemo(() => {
    const ids = new Map<string, SharedEntryHome>();
    const keys = new Map<string, SharedEntryHome>();
    // `me` may be partial in tests and while it loads.
    const here = me?.site?.id;
    if (!here) {
      return { byId: ids, byKey: keys };
    }
    const workspaces = new Set((me.sites ?? []).map((site) => site.id));
    for (const item of models ?? []) {
      const { home } = item;
      if (home && home.siteId !== here) {
        const shared = { ...home, canOpen: workspaces.has(home.siteId) };
        ids.set(item.definition.id, shared);
        keys.set(item.definition.apiKey, shared);
      }
    }
    return { byId: ids, byKey: keys };
  }, [me, models]);
  const homeOf = useCallback(
    (modelId: string | undefined) => (modelId ? byId.get(modelId) : undefined),
    [byId],
  );
  const homeOfKey = useCallback(
    (modelKey: string | undefined) => (modelKey ? byKey.get(modelKey) : undefined),
    [byKey],
  );
  return { homeOf, homeOfKey };
};
