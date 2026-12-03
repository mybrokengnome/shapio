import type { PromotionPlanEntry } from '@shapio/client';
import { AlertTriangle, Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { StatusChip } from '@/components/StatusChip';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldLabel } from '@/components/ui/field';
import { EntryDiffCard } from '../../../ChangeSet/EntryDiffCard';
import { ENTRY_STATUS_DISPLAY, entryReasonKey, showsEntryReasonDetail } from '../../constants';
import { toEntryDiffItem } from '../../helpers/entryDiff';
import { canOverwrite, entryKey } from '../../helpers/planState';
import { RerunButton } from '../RerunButton';

type EntryCardProps = {
  entry: PromotionPlanEntry;
  overwrite: boolean;
  onOverwriteChange: (overwrite: boolean) => void;
  /** Runs the dry run again (offered when the plan calls this entry's overwrite choice out of date). */
  onRerun: () => void;
};

/**
 * One entry locale of the dry run: this workspace's published value against the pulled one, its outcome, why
 * it conflicts, and for an entry edited here since, the choice to overwrite those edits (kept on screen once the
 * dry run runs again with it, when the entry reads as updated).
 */
export const EntryCard = ({ entry, overwrite, onOverwriteChange, onRerun }: EntryCardProps) => {
  const { t } = useTranslation();
  const outcome = ENTRY_STATUS_DISPLAY[entry.status];
  const checkboxId = `overwrite-${entryKey(entry).replace('/', '-')}`;
  const stale = entry.reason === 'staleOverwrite';
  return (
    <EntryDiffCard
      item={toEntryDiffItem(entry)}
      diff="incoming"
      onRemove={undefined}
      // Only an entry this workspace already has (and can open) gets a link.
      openable={entry.status === 'updated' || entry.reason === 'changedOnTarget'}
      badges={<StatusChip tone={outcome.tone} size="sm" label={t(outcome.labelKey)} />}
    >
      {entry.reason || entry.draftKept || canOverwrite(entry) ? (
        <div className="space-y-3 border-t px-5 py-3 text-sm">
          {entry.reason ? (
            <p className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
              <span>
                {t(entryReasonKey(entry.reason))}
                {entry.detail && showsEntryReasonDetail(entry.reason) ? (
                  <span className="block text-meta text-muted-foreground">{entry.detail}</span>
                ) : null}
              </span>
            </p>
          ) : null}
          {stale ? <RerunButton onRerun={onRerun} /> : null}
          {canOverwrite(entry) ? (
            <Field orientation="horizontal">
              <Checkbox
                id={checkboxId}
                checked={overwrite}
                onCheckedChange={(checked) => onOverwriteChange(checked === true)}
              />
              <FieldLabel htmlFor={checkboxId} className="font-medium">
                {t('incoming.entries.overwrite')}
              </FieldLabel>
            </Field>
          ) : null}
          {entry.draftKept ? (
            <p className="flex items-start gap-2 text-muted-foreground">
              <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              {t('incoming.entries.draftKept')}
            </p>
          ) : null}
        </div>
      ) : null}
    </EntryDiffCard>
  );
};
