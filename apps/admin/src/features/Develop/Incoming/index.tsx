import { useParams } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { useEnvironments } from '@/api/environments';
import { EmptyState } from '@/components/EmptyState';
import { NoAccess } from '@/components/NoAccess';
import { Page } from '@/components/Page';
import { QueryView } from '@/components/QueryView';
import { useDevelopPermissions } from '../Changes/hooks/useDevelopPermissions';
import { View } from './View';

/** Incoming from <environment> (plan promotion §9): shipped sets on an upstream, dry run, and pull. */
export const Incoming = () => {
  const { t } = useTranslation();
  const { environmentId } = useParams({ from: '/app/changes/incoming/$environmentId' });
  const { canManageChanges } = useDevelopPermissions();
  const environments = useEnvironments(canManageChanges);
  if (!canManageChanges) {
    return (
      <Page>
        <NoAccess />
      </Page>
    );
  }
  return (
    <QueryView query={environments} loadingRows={6}>
      {(data) => {
        const environment = data.find((candidate) => candidate.id === environmentId);
        return environment ? (
          <View environment={environment} />
        ) : (
          <Page>
            <EmptyState
              title={t('incoming.environmentMissing')}
              description={t('incoming.environmentMissingDescription')}
            />
          </Page>
        );
      }}
    </QueryView>
  );
};
