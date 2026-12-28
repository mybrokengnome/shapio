import { useTranslation } from 'react-i18next';
import { useMe } from '@/api/auth';
import { useDefinitions } from '@/api/schema';
import { useEntryReferrers } from '@/api/sharedEntries';

/**
 * Who links to a saved entry, read once for the whole screen:
 * - `linkedFrom`: the query behind "Linked from" in the settings drawer; undefined (and never sent) for a new
 *   entry, or one of a type homed in another workspace, which this workspace only reads.
 * - `linkNote`: for a shared entry in its home workspace, "N entries in other workspaces link to this.", for
 *   the unpublish and delete confirmations; undefined otherwise and while nothing links from elsewhere.
 */
export const useLinkedFromAndLinkNote = (
  modelKey: string,
  modelId: string,
  entryId: string | undefined,
  locale: string | undefined,
) => {
  const { t } = useTranslation();
  const here = useMe().data?.site.id;
  const item = useDefinitions('model').data?.find(({ definition }) => definition.id === modelId);
  const home = item?.home?.siteId;
  const ownedHere = here !== undefined && item !== undefined && (home === undefined || home === here);
  const shown = ownedHere && entryId !== undefined;
  const query = useEntryReferrers(modelKey, entryId, locale, shown);
  const count = shown && home === here ? (query.data?.otherWorkspaces.entries ?? 0) : 0;
  return {
    linkedFrom: shown ? query : undefined,
    linkNote: count > 0 ? t('sharedEntries.referenced.linkNote', { count }) : undefined,
  };
};
