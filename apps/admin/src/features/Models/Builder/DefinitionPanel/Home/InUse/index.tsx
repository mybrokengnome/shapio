import type { HomeInUseDetails } from '@shapio/client';
import { AlertCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Alert, AlertDescription } from '@/components/ui/alert';

type InUseProps = {
  inUse: HomeInUseDetails;
  /** Workspace names by key (the refusal names workspaces by key only). */
  nameOf: (key: string) => string | undefined;
};

/**
 * Why the home couldn't change (409 `HOME_IN_USE`), in plain words with the counts: entries never move between
 * workspaces, and other workspaces' links never disappear silently. Per workspace only for admins who see
 * every workspace (the server sends the breakdown to them only).
 */
export const InUse = ({ inUse, nameOf }: InUseProps) => {
  const { t } = useTranslation();
  const message =
    inUse.reason === 'entriesElsewhere'
      ? t('sharedEntries.home.inUse.entriesElsewhere', { count: inUse.entries })
      : t('sharedEntries.home.inUse.linkedFromElsewhere', { count: inUse.entries });
  return (
    <Alert variant="destructive">
      <AlertCircle aria-hidden="true" />
      <AlertDescription className="space-y-1">
        <p>{message}</p>
        {inUse.sites && inUse.sites.length > 0 ? (
          <ul className="list-disc pl-4">
            {inUse.sites.map((site) => (
              <li key={site.siteId}>
                {t('sharedEntries.workspaceCount', {
                  workspace:
                    (site.key && nameOf(site.key)) ?? site.key ?? t('sharedEntries.deletedWorkspace'),
                  count: site.entries,
                })}
              </li>
            ))}
          </ul>
        ) : null}
      </AlertDescription>
    </Alert>
  );
};
