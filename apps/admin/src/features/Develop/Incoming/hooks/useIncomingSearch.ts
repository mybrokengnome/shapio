import { useNavigate, useSearch } from '@tanstack/react-router';
import { useCursorPager } from '@/features/Publishing/hooks/useCursorPager';

/** The Incoming page's URL state: the upstream list's page and the set whose dry run is open. */
export const useIncomingSearch = () => {
  const { cursor, set } = useSearch({ from: '/app/changes/incoming/$environmentId' });
  const navigate = useNavigate({ from: '/changes/incoming/$environmentId' });
  const { pagerProps } = useCursorPager(
    cursor,
    (next) => void navigate({ search: (previous) => ({ ...previous, cursor: next }) }),
  );
  return {
    cursor,
    selectedSetId: set,
    pagerProps,
    openDryRun: (changeSetId: string) =>
      void navigate({ search: (previous) => ({ ...previous, set: changeSetId }) }),
    closeDryRun: () => void navigate({ search: (previous) => ({ ...previous, set: undefined }) }),
  };
};
