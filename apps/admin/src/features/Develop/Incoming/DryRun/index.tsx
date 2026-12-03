import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { usePromotionDryRun } from '@/api/environments';
import { LoadingState } from '@/components/LoadingState';
import { QueryView } from '@/components/QueryView';
import {
  definitionChoice,
  definitionKey,
  definitionOverwriteOf,
  entryChoice,
  entryKey,
  entryOverwriteOf,
  overwritesOf,
  planBlockers,
  staleChoiceKeys,
} from '../helpers/planState';
import { useOverwriteChoices } from '../hooks/useOverwriteChoices';
import { usePull } from '../hooks/usePull';
import { DefinitionCard } from './DefinitionCard';
import { EntryCard } from './EntryCard';
import { Summary } from './Summary';

type DryRunProps = {
  environmentId: string;
  changeSetId: string;
  onClose: () => void;
};

/**
 * The dry run of pulling one upstream set, inline under the list: its summary with Pull, then each definition
 * and each entry locale as it would land here. Overwrite choices live here until the pull starts; each one runs
 * the dry run again with every choice, so the plan shows what the pull will do. A choice the plan calls out of
 * date is dropped when the dry run runs again. Entries of content types the caller may not read in full get
 * no card: the summary counts them. Mount it with `key={changeSetId}` so a new set starts with no choices.
 */
export const DryRun = ({ environmentId, changeSetId, onClose }: DryRunProps) => {
  const { t } = useTranslation();
  const { choices, setChoice } = useOverwriteChoices();
  const requested = useMemo(() => [...choices.values()], [choices]);
  const dryRun = usePromotionDryRun(environmentId, changeSetId, requested);
  const pull = usePull(environmentId);
  if (dryRun.isPending) {
    return (
      <div role="status" className="space-y-2">
        <p className="text-meta text-muted-foreground">{t('incoming.dryRunLoading')}</p>
        <LoadingState rows={4} />
      </div>
    );
  }
  return (
    <QueryView query={dryRun}>
      {(plan) => {
        const overwrite = overwritesOf(plan, choices);
        const stale = staleChoiceKeys(plan);
        // Dropping an out-of-date choice changes the request, which runs the dry run again by itself.
        const rerun = () => {
          if (stale.length > 0) {
            stale.forEach((key) => setChoice(key, null));
          } else {
            void dryRun.refetch();
          }
        };
        return (
          <div className="space-y-4">
            <Summary
              plan={plan}
              blockers={planBlockers(plan, choices)}
              overwrites={overwrite}
              refreshing={dryRun.isFetching}
              onRefresh={rerun}
              onClose={onClose}
              pull={{
                pending: pull.pending,
                error: pull.error,
                alreadyPulledSetId: plan.alreadyPulled?.changeSetId ?? pull.alreadyPulledSetId,
                onPull: () => pull.start(changeSetId, overwrite),
              }}
            />
            {plan.definitions.map((definition) => (
              <DefinitionCard
                key={definition.id}
                definition={definition}
                olderClients={plan.olderClients}
                useUpstream={definitionChoice(definition, choices) !== undefined}
                onUseUpstreamChange={(value) =>
                  setChoice(definitionKey(definition), value ? definitionOverwriteOf(definition) : null)
                }
                onRerun={rerun}
              />
            ))}
            {plan.entries
              .filter((entry) => entry.status !== 'restricted')
              .map((entry) => (
                <EntryCard
                  key={entryKey(entry)}
                  entry={entry}
                  overwrite={entryChoice(entry, choices) !== undefined}
                  onOverwriteChange={(value) =>
                    setChoice(entryKey(entry), value ? entryOverwriteOf(entry) : null)
                  }
                  onRerun={rerun}
                />
              ))}
          </div>
        );
      }}
    </QueryView>
  );
};
