import type { Environment } from '@shapio/client';
import { Link } from '@tanstack/react-router';
import { Download, Pencil, PlugZap, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { InlineConfirm } from '@/components/InlineConfirm';
import { Panel } from '@/components/Panel';
import { StatusChip } from '@/components/StatusChip';
import { Button } from '@/components/ui/button';
import { DetailList } from '../../DetailList';
import { EnabledChip } from '../../EnabledChip';
import { useEnvironmentActions } from '../hooks/useEnvironmentActions';
import { TestResult } from '../TestResult';

type CardProps = {
  environment: Environment;
  /** `deployments.manage`: edit and delete. */
  canManage: boolean;
  onEdit: (environment: Environment) => void;
};

/**
 * One environment: where it points, whether a token is stored (never the token), Incoming, Test with its result
 * in place, and for managers Edit and Delete.
 */
export const Card = ({ environment, canManage, onEdit }: CardProps) => {
  const { t } = useTranslation();
  const actions = useEnvironmentActions(environment);
  return (
    <Panel
      title={environment.name}
      titleAs="h3"
      description={environment.url}
      actions={<EnabledChip enabled={environment.enabled} />}
      bodyClassName="space-y-4"
    >
      <DetailList
        className="grid-cols-2"
        items={[
          {
            label: t('publishing.environments.upstreamWorkspace'),
            value: <span className="font-mono">{environment.upstreamSiteKey}</span>,
          },
          {
            label: t('publishing.environments.token'),
            value: environment.secretEnvRef ? (
              // A server variable's name can be long: it wraps under the chip instead of widening the card.
              <span className="flex flex-col items-start gap-1">
                <StatusChip tone="success" size="sm" label={t('publishing.environments.tokenFromEnv')} />
                <span className="font-mono text-meta break-all">{environment.secretEnvRef}</span>
              </span>
            ) : environment.secretUnreadable ? (
              <StatusChip tone="danger" size="sm" label={t('publishing.environments.tokenUnreadable')} />
            ) : environment.hasSecret ? (
              <StatusChip tone="success" size="sm" label={t('publishing.deployments.secretStored')} />
            ) : (
              <StatusChip tone="warning" size="sm" label={t('publishing.environments.tokenMissing')} />
            ),
          },
        ]}
      />
      {actions.testResult ? <TestResult result={actions.testResult} /> : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {canManage ? (
          <div className="mr-auto flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('publishing.environments.editNamed', { name: environment.name })}
              title={t('publishing.environments.editNamed', { name: environment.name })}
              onClick={() => onEdit(environment)}
            >
              <Pencil aria-hidden="true" />
            </Button>
            <InlineConfirm
              tone="danger"
              title={t('publishing.environments.deleteTitle', { name: environment.name })}
              description={t('publishing.environments.deleteDescription')}
              confirmLabel={t('common.delete')}
              onConfirm={actions.remove}
              trigger={
                <Button
                  variant="destructive-ghost"
                  size="icon-sm"
                  aria-label={t('publishing.environments.deleteNamed', { name: environment.name })}
                >
                  <Trash2 aria-hidden="true" />
                </Button>
              }
            />
          </div>
        ) : null}
        <Button variant="outline" size="sm" disabled={actions.testing} onClick={actions.runTest}>
          <PlugZap aria-hidden="true" />
          {actions.testing ? t('publishing.environments.testing') : t('publishing.environments.test')}
        </Button>
        <Button asChild size="sm">
          <Link to="/changes/incoming/$environmentId" params={{ environmentId: environment.id }}>
            <Download aria-hidden="true" />
            {t('publishing.environments.incoming')}
          </Link>
        </Button>
      </div>
    </Panel>
  );
};
