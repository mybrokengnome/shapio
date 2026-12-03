import type { HomeInUseDetails } from '@shapio/client';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { hasErrorCode } from '@/api/errors';
import { homeInUseOf, useSetHome } from '@/api/sharedEntries';
import { useDefinitionDraftStore } from '@/stores/definitionDraft';
import { useReloadDraft } from './useReloadDraft';

/**
 * Sets, moves, or clears the home workspace of a shared content type's entries, against the version the draft
 * is based on (plan shared-content, D1). On success the draft (clean: the action is off while it has edits)
 * starts over from the new revision, so the builder doesn't report its own change as a remote one. A version
 * conflict goes to `onConflict` (the builder's reload banner); `HOME_IN_USE` is kept as `inUse` for the panel
 * to explain with its counts; other refusals reject for the confirmation to show.
 */
export const useHomeChange = (id: string, onConflict: () => void) => {
  const { t } = useTranslation();
  const setHome = useSetHome();
  const reloadDraft = useReloadDraft('model', id);
  const [inUse, setInUse] = useState<HomeInUseDetails | undefined>(undefined);
  const changeHome = async (siteId: string | null) => {
    const version = useDefinitionDraftStore.getState().baseVersion;
    setInUse(undefined);
    try {
      await setHome.mutateAsync({ id, input: { siteId, version } });
    } catch (error) {
      if (hasErrorCode(error, 'SCHEMA_VERSION_CONFLICT')) {
        onConflict();
        return;
      }
      const refusal = homeInUseOf(error);
      if (refusal) {
        setInUse(refusal);
        return;
      }
      throw error;
    }
    await reloadDraft('replace');
    toast.success(t(siteId === null ? 'sharedEntries.home.cleared' : 'sharedEntries.home.saved'));
  };
  return { changeHome, inUse };
};
