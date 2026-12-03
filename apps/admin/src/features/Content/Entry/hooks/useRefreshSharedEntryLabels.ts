import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useSharedEntryHomes } from '@/hooks/useSharedEntryHomes';

/**
 * After a save the server accepted, the shared entries it links are published in their homes (plan
 * shared-content, D8), but the labels on screen may have been read while one was not. Reads the lists of
 * every type homed in another workspace again (only the ones on screen refetch), so a "Not published" label
 * doesn't outlive the save that proved otherwise.
 */
export const useRefreshSharedEntryLabels = () => {
  const queryClient = useQueryClient();
  const { homeOfKey } = useSharedEntryHomes();
  const refreshSharedEntryLabels = useCallback(
    () =>
      queryClient.invalidateQueries({
        predicate: ({ queryKey: [scope, modelKey, part] }) =>
          scope === 'content' &&
          part === 'list' &&
          typeof modelKey === 'string' &&
          homeOfKey(modelKey) !== undefined,
      }),
    [queryClient, homeOfKey],
  );
  return { refreshSharedEntryLabels };
};
