import { Share2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '@/components/EmptyState';
import type { SharedEntryHome } from '@/hooks/useSharedEntryHomes';
import { OpenInHome } from '../OpenInHome';

type SharedEntryElsewhereProps = {
  home: SharedEntryHome;
  modelKey: string;
  /** The entry the URL names; absent for a single type (its one entry). */
  entryId?: string;
  locale?: string | null;
};

/**
 * An entry of a type whose shared entries live in another workspace, opened here (plan shared-content, D10):
 * it is edited only in its home, so the editor never opens; the link goes there for admins who work there.
 */
export const SharedEntryElsewhere = ({ home, modelKey, entryId, locale }: SharedEntryElsewhereProps) => {
  const { t } = useTranslation();
  return (
    <EmptyState
      icon={Share2}
      title={t('sharedEntries.entry.title', { workspace: home.name })}
      description={t('sharedEntries.entry.description')}
      action={
        <OpenInHome home={home} modelKey={modelKey} entryId={entryId} locale={locale} variant="default" />
      }
    />
  );
};
