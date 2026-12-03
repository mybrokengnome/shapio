import { ArrowUpRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { workspaceContentUrl } from '@/helpers/sharedEntries';
import type { SharedEntryHome } from '@/hooks/useSharedEntryHomes';

type OpenInHomeLinkProps = {
  home: SharedEntryHome;
  modelKey: string;
  entryId: string;
  /** The entry's title, for the link's accessible name. */
  item: string;
};

/**
 * Opens a linked shared entry in its home workspace, where it is edited (a full navigation). Only for admins
 * who work there; nothing otherwise.
 */
export const OpenInHomeLink = ({ home, modelKey, entryId, item }: OpenInHomeLinkProps) => {
  const { t } = useTranslation();
  if (!home.canOpen) {
    return null;
  }
  return (
    <Button asChild variant="ghost" size="icon-sm">
      <a
        href={workspaceContentUrl(home.key, { modelKey, entryId })}
        aria-label={t('sharedEntries.relation.open', { item, workspace: home.name })}
      >
        <ArrowUpRight aria-hidden="true" />
      </a>
    </Button>
  );
};
