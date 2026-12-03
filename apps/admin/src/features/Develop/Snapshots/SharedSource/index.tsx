import type { Snapshot } from '@shapio/client';
import { useTranslation } from 'react-i18next';
import { snapshotHomesOf } from '@/api/sharedEntries';
import { cn } from '@/helpers/cn';

type SharedSourceProps = { snapshot: Snapshot; className?: string };

/**
 * The home workspaces a ledger row reads shared entries from, each at its home number: "Shared entries from
 * Main (snapshot 12) changed" on a number the fan-out took, "Reads shared entries from Main (snapshot 12) and
 * Docs (snapshot 4)" on another number that links homes. Nothing on rows without homes.
 */
export const SharedSource = ({ snapshot, className }: SharedSourceProps) => {
  const { t, i18n } = useTranslation();
  const homes = snapshotHomesOf(snapshot);
  if (homes.length === 0) {
    return null;
  }
  const names = new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(
    homes.map((home) =>
      t('sharedEntries.snapshot.home', {
        workspace: home.name ?? home.key ?? t('sharedEntries.snapshot.deletedHome'),
        seq: home.snapshot,
      }),
    ),
  );
  return (
    <span className={cn('text-meta text-muted-foreground', className)}>
      {snapshot.source === 'shared'
        ? t('sharedEntries.snapshot.changed', { homes: names })
        : t('sharedEntries.snapshot.reads', { homes: names })}
    </span>
  );
};
