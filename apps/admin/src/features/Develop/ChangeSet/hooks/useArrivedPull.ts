import { useArrivedPromotion } from '@/api/promotions';
import { useDevelopPermissions } from '../../Changes/hooks/useDevelopPermissions';

/**
 * The pull that created this set, when one did (pulls are read with `changes.manage`). Only the refused-ship
 * notice asks for it, for the environment to run the dry run again through; the set itself carries its
 * provenance (`promotedFrom`).
 */
export const useArrivedPull = (changeSetId: string) => {
  const { canManageChanges } = useDevelopPermissions();
  return useArrivedPromotion(changeSetId, canManageChanges).data;
};
