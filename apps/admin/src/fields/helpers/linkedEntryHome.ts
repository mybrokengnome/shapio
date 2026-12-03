import type { SharedEntryHome } from '@/hooks/useSharedEntryHomes';
import type { LinkedEntryLabel } from '../hooks/useEntryLabels';

/** The label with the home of its model's shared entries, when they live in another workspace. */
export const withHome = (
  label: LinkedEntryLabel,
  homeOfKey: (modelKey: string) => SharedEntryHome | undefined,
): LinkedEntryLabel => {
  const home = homeOfKey(label.model);
  return home ? { ...label, home } : label;
};
