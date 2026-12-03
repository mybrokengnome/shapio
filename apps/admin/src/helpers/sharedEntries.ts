import { routerBasePath } from '@/app/basePath';
import { withSitePrefix } from '@/app/sitePaths';

type ContentPage = { modelKey: string; entryId?: string; locale?: string | null };

/**
 * The URL of a content page in another workspace: a shared entry's home (plan shared-content, D10). Opening it
 * is a full navigation, since a page load works on one workspace only.
 */
export const workspaceContentUrl = (workspaceKey: string, { modelKey, entryId, locale }: ContentPage) => {
  const path = `/content/${encodeURIComponent(modelKey)}${entryId ? `/${encodeURIComponent(entryId)}` : ''}`;
  const search = locale ? `?locale=${encodeURIComponent(locale)}` : '';
  return `${routerBasePath().replace(/\/$/, '')}${withSitePrefix(path, workspaceKey)}${search}`;
};
