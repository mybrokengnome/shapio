import type { FieldDefinition } from '@shapio/schema';
import { i18next } from '@/app/i18n';
import type { SharedEntryHome } from '@/hooks/useSharedEntryHomes';
import type { LinkedEntryLabel } from '../hooks/useEntryLabels';

/** The label with the home of its model's shared entries, when they live in another workspace. */
export const withHome = (
  label: LinkedEntryLabel,
  homeOfKey: (modelKey: string) => SharedEntryHome | undefined,
): LinkedEntryLabel => {
  const home = homeOfKey(label.model);
  return home ? { ...label, home } : label;
};

/**
 * A relation to a type whose shared entries live in another workspace accepts a new link only to an entry the
 * home has published (plan shared-content, D8); the server refuses others as `RELATION_TARGET_MISSING`. Says
 * so plainly instead of "no longer exists"; undefined for every other issue and field.
 */
export const homeRelationIssueOf = (
  issue: { code: string },
  field: FieldDefinition | undefined,
  homeOf: (modelId: string | undefined) => SharedEntryHome | undefined,
): string | undefined => {
  if (issue.code !== 'RELATION_TARGET_MISSING' || field?.type !== 'relation') {
    return undefined;
  }
  const target: unknown = field.settings?.target;
  const home = typeof target === 'string' ? homeOf(target) : undefined;
  return home ? i18next.t('sharedEntries.relation.notPublishedIssue', { workspace: home.name }) : undefined;
};
