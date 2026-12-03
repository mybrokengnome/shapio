import type { Environment } from '@shapio/client';
import { Plus, Waypoints } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useEnvironments } from '@/api/environments';
import { EmptyState } from '@/components/EmptyState';
import { NoAccess } from '@/components/NoAccess';
import { Page } from '@/components/Page';
import { QueryView } from '@/components/QueryView';
import { Button } from '@/components/ui/button';
import { Header } from '../Header';
import { usePublishingPermissions } from '../hooks/usePublishingPermissions';
import { Card } from './Card';
import { CreateSheet } from './CreateSheet';
import { EditSheet } from './EditSheet';

/**
 * The instances this workspace pulls shipped change sets from (plan promotion §9), as cards. Everyone who may
 * manage changes sees them and opens Incoming; adding, editing and deleting them needs `deployments.manage`.
 */
export const Environments = () => {
  const { t } = useTranslation();
  const { permissions, canManageDeployments } = usePublishingPermissions();
  const canRead = permissions.includes('changes.manage');
  const environments = useEnvironments(canRead);
  const [creating, setCreating] = useState(false);
  // The sheet stays mounted with the last environment while it closes.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  // The edited environment comes from the list, so a version someone else saved replaces it in the sheet.
  const editing = environments.data?.find((environment) => environment.id === editingId);
  const createButton = canManageDeployments ? (
    <Button onClick={() => setCreating(true)}>
      <Plus aria-hidden="true" />
      {t('publishing.environments.create')}
    </Button>
  ) : undefined;
  if (!canRead) {
    return (
      <Page>
        <Header />
        <NoAccess />
      </Page>
    );
  }
  return (
    <Page>
      <Header actions={createButton} />
      <QueryView
        query={environments}
        isEmpty={(data) => data.length === 0}
        empty={
          <EmptyState
            icon={Waypoints}
            title={t('publishing.environments.empty')}
            description={t('publishing.environments.emptyDescription')}
            action={createButton}
          />
        }
      >
        {(data) => (
          <ul
            aria-label={t('publishing.nav.environments')}
            className="grid gap-4 md:grid-cols-2 xl:grid-cols-3"
          >
            {data.map((environment: Environment) => (
              <li key={environment.id} className="grid">
                <Card
                  environment={environment}
                  canManage={canManageDeployments}
                  onEdit={(target) => {
                    setEditingId(target.id);
                    setEditOpen(true);
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </QueryView>
      <CreateSheet open={creating} onOpenChange={setCreating} onCreated={() => setCreating(false)} />
      {editing ? <EditSheet environment={editing} open={editOpen} onOpenChange={setEditOpen} /> : null}
    </Page>
  );
};
