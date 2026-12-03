import type { DefinitionHome } from '@shapio/client';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useMe } from '@/api/auth';

/**
 * The workspaces a shared content type's entries can live in, as select options ("Shared from Blog"), by
 * name; the current home stays listed even when the admin holds no role there. Names by workspace ID and by
 * key, for sentences (refusals name workspaces by key).
 */
export const useHomeChoicesAndNames = (home: DefinitionHome) => {
  const { t } = useTranslation();
  const sites = useMe().data?.sites;
  return useMemo(() => {
    const workspaces = [...(sites ?? [])];
    if (home && !workspaces.some((site) => site.id === home.siteId)) {
      workspaces.push({ id: home.siteId, key: home.key, name: home.name, isPrimary: false });
    }
    workspaces.sort((a, b) => a.name.localeCompare(b.name));
    const byId = new Map(workspaces.map((site) => [site.id, site.name]));
    const byKey = new Map(workspaces.map((site) => [site.key, site.name]));
    return {
      choices: workspaces.map((site) => ({
        value: site.id,
        label: t('sharedEntries.home.sharedFrom', { workspace: site.name }),
      })),
      nameOfId: (id: string) => byId.get(id),
      nameOfKey: (key: string) => byKey.get(key),
    };
  }, [sites, home, t]);
};
