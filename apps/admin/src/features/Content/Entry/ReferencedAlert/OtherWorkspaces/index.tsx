import type { OtherWorkspaceReferrers } from '@shapio/client';
import { useTranslation } from 'react-i18next';

type OtherWorkspacesProps = {
  links: OtherWorkspaceReferrers;
  /** Entries of this workspace link too (listed above): say "also"; otherwise the alert's sentence counts. */
  also: boolean;
};

/**
 * "Also linked from N entries in other workspaces": a shared entry's links from other workspaces, counted and
 * never listed (plan shared-content, D6); per workspace for admins who see every workspace.
 */
export const OtherWorkspaces = ({ links, also }: OtherWorkspacesProps) => {
  const { t } = useTranslation();
  return (
    <div className="space-y-1">
      {also ? <p>{t('sharedEntries.referenced.otherWorkspaces', { count: links.entries })}</p> : null}
      {links.workspaces && links.workspaces.length > 0 ? (
        <ul className="list-disc pl-4">
          {links.workspaces.map(({ workspace, entries }) => (
            <li key={workspace.key}>
              {t('sharedEntries.workspaceCount', { workspace: workspace.name, count: entries })}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
};
