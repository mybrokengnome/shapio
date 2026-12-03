import type { OlderClients, PromotionPlanDefinition } from '@shapio/client';
import { AlertTriangle, Globe2, Link2 } from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Panel } from '@/components/Panel';
import { StatusChip } from '@/components/StatusChip';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldLabel } from '@/components/ui/field';
import { OlderClientsLine } from '@/features/Models/Builder/ReviewSheet/OlderClientsLine';
import { describeChange } from '@/features/Models/helpers/describeChange';
import { changeOlderClientsEffect, showsOlderClients } from '@/features/Models/helpers/olderClients';
import { useDefinitionName } from '@/features/Models/hooks/useDefinitionName';
import { cn } from '@/helpers/cn';
import { ClassificationChip } from '../../../ChangeSet/ClassificationChip';
import { classOfChange, signOfChange } from '../../../ChangeSet/helpers/classification';
import { DEFINITION_ACTION_DISPLAY, definitionReasonKey } from '../../constants';
import { definitionChangesOf, olderClientsEffectAt } from '../../helpers/definitionChanges';
import { canUseUpstream } from '../../helpers/planState';
import { RerunButton } from '../RerunButton';

const SIGN_CLASSES = {
  '+': 'text-success',
  '−': 'text-destructive',
  '~': 'text-muted-foreground',
} as const;

type DefinitionCardProps = {
  definition: PromotionPlanDefinition;
  /** Readers on older schema versions here (the plan's), for each breaking change's line. */
  olderClients: OlderClients;
  /** A dependency that differs here: the choice to take the upstream's version. */
  useUpstream: boolean;
  onUseUpstreamChange: (useUpstream: boolean) => void;
  /** Runs the dry run again (offered when the plan calls this definition's choice out of date). */
  onRerun: () => void;
};

/**
 * One definition of the dry run: what pulling does to it here (new, changed, deleted, already here, or a
 * conflict and why), each change from this workspace's version to the upstream's, and why the upstream's
 * version doesn't validate here when it doesn't. A breaking change says what older clients here see. A
 * definition the set's entries need but the set did not change says so, and when it differs here, offers to
 * take the upstream's version.
 */
export const DefinitionCard = ({
  definition,
  olderClients,
  useUpstream,
  onUseUpstreamChange,
  onRerun,
}: DefinitionCardProps) => {
  const { t } = useTranslation();
  const { definitionName } = useDefinitionName();
  const { before, after, changes, name } = useMemo(() => definitionChangesOf(definition), [definition]);
  const display = DEFINITION_ACTION_DISPLAY[definition.action];
  const hasBody = changes.length > 0 || definition.issues.length > 0;
  const checkboxId = `use-upstream-${definition.id}`;
  return (
    <Panel
      title={name}
      titleAs="h3"
      flush
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip tone={display.tone} size="sm" label={t(display.labelKey)} />
          {definition.scope === 'network' ? (
            <Badge variant="outline">
              <Globe2 aria-hidden="true" />
              {t('changes.review.shared')}
            </Badge>
          ) : null}
          {definition.apiKey ? (
            <span className="font-mono text-meta text-muted-foreground">{definition.apiKey}</span>
          ) : null}
        </div>
      }
    >
      {definition.reason ? (
        <p
          className={cn(
            'flex items-start gap-2 px-5 py-3 text-sm',
            hasBody && 'border-b',
            definition.action === 'skip' && 'text-muted-foreground',
          )}
        >
          {definition.action === 'conflict' ? (
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
          ) : null}
          <span className="space-y-2">
            <span className="block">{t(definitionReasonKey(definition.reason))}</span>
            {definition.reason === 'staleOverwrite' ? <RerunButton onRerun={onRerun} /> : null}
          </span>
        </p>
      ) : null}
      {changes.length > 0 ? (
        <ul aria-label={t('changes.review.schemaChangesOf', { name })} className="divide-y text-sm">
          {changes.map((change, index) => {
            const sign = signOfChange(change);
            const olderClientsEffect = showsOlderClients(change)
              ? changeOlderClientsEffect(
                  change,
                  olderClientsEffectAt(definition, changes, index),
                  definition.id,
                  olderClients,
                )
              : null;
            return (
              <li
                key={`${change.kind}-${change.fieldId ?? ''}-${change.property ?? ''}-${index}`}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5"
              >
                <span
                  aria-hidden="true"
                  className={cn('w-3 shrink-0 font-mono font-semibold', SIGN_CLASSES[sign])}
                >
                  {sign}
                </span>
                <span className="min-w-0 flex-1">
                  {describeChange(change, before, after, { definitionName })}
                </span>
                <ClassificationChip changeClass={classOfChange(change)} size="sm" />
                {olderClientsEffect ? (
                  <OlderClientsLine effect={olderClientsEffect} className="basis-full pl-6" />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {definition.issues.length > 0 ? (
        <ul className={cn('space-y-1 px-5 py-3 text-sm text-destructive', changes.length > 0 && 'border-t')}>
          {definition.issues.map((issue) => (
            <li key={`${issue.path}-${issue.code}`}>
              {issue.path ? <span className="font-mono">{issue.path}: </span> : null}
              {issue.message}
            </li>
          ))}
        </ul>
      ) : null}
      {definition.dependency ? (
        <div className="space-y-3 border-t px-5 py-3 text-sm">
          <p className="flex items-start gap-2 text-muted-foreground">
            <Link2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            {t('incoming.definitions.neededByEntries')}
          </p>
          {canUseUpstream(definition) ? (
            <Field orientation="horizontal">
              <Checkbox
                id={checkboxId}
                checked={useUpstream}
                onCheckedChange={(checked) => onUseUpstreamChange(checked === true)}
              />
              <FieldLabel htmlFor={checkboxId} className="font-medium">
                {t('incoming.definitions.useUpstream')}
              </FieldLabel>
            </Field>
          ) : null}
          {definition.overwrite ? (
            <p className="text-muted-foreground">{t('incoming.definitions.usesUpstream')}</p>
          ) : null}
        </div>
      ) : null}
      {!hasBody && !definition.reason && !definition.dependency ? (
        <p className="px-5 py-4 text-meta text-muted-foreground">{t('changes.review.noSchemaChanges')}</p>
      ) : null}
    </Panel>
  );
};
