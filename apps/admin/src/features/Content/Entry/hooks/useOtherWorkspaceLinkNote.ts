import { useTranslation } from 'react-i18next';
import { useMe } from '@/api/auth';
import { useDefinitions } from '@/api/schema';
import { useEntryReferrers } from '@/api/sharedEntries';

/**
 * For a shared entry in its home workspace (plan shared-content, D6): "N entries in other workspaces link to
 * this.", for the unpublish and delete confirmations. Unpublishing hides it there; deleting is refused while
 * they link. Read only for types homed here; undefined otherwise and while nothing links from elsewhere.
 */
export const useOtherWorkspaceLinkNote = (modelKey: string, modelId: string, entryId: string | undefined) => {
  const { t } = useTranslation();
  const here = useMe().data?.site.id;
  const item = useDefinitions('model').data?.find(({ definition }) => definition.id === modelId);
  const homedHere = here !== undefined && item !== undefined && item.home?.siteId === here;
  const { data } = useEntryReferrers(modelKey, entryId, homedHere);
  const count = homedHere ? (data?.otherWorkspaces.entries ?? 0) : 0;
  return { linkNote: count > 0 ? t('sharedEntries.referenced.linkNote', { count }) : undefined };
};
