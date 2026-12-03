import type { DefinitionHome } from '@shapio/client';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { InfoHint } from '@/components/InfoHint';
import { InlineConfirm } from '@/components/InlineConfirm';
import { Button } from '@/components/ui/button';
import { useSchemaScopeAccess } from '@/hooks/useSchemaScopeAccess';
import { SelectControl } from '../../controls/SelectControl';
import { useHomeChange } from '../../hooks/useHomeChange';
import { useHomeChoicesAndNames } from '../../hooks/useHomeChoicesAndNames';
import { PanelSection } from '../../PanelSection';
import { InUse } from './InUse';

type HomeProps = {
  id: string;
  label: string;
  /** The home workspace of its entries now; null when each workspace has its own. */
  home: DefinitionHome;
  /** Unsaved edits or a change still running: the home can't change until they are saved or discarded. */
  blocked: boolean;
  /** The schema lock is on (its notice says why). */
  locked: boolean;
  /** The definition moved since the draft loaded: the builder shows its reload banner. */
  onConflict: () => void;
  /** The type this one extends: a kind's entries live where its family's do (set on the root). */
  parentLabel?: string;
  /** Kinds below this type (all levels): their entries move with it. */
  kindCount: number;
};

/**
 * Where a shared content type's entries live (plan shared-content, D10): each workspace has its own, or they
 * are shared entries from one home workspace, edited there and read (and linked to) everywhere else. Changing
 * it needs `schema.create` on every workspace and is confirmed in place; `HOME_IN_USE` is explained below.
 */
export const Home = ({ id, label, home, blocked, locked, onConflict, parentLabel, kindCount }: HomeProps) => {
  const { t } = useTranslation();
  const { canShare } = useSchemaScopeAccess();
  const { choices, nameOfId, nameOfKey } = useHomeChoicesAndNames(home);
  const { changeHome, inUse } = useHomeChange(id, onConflict);
  const [choice, setChoice] = useState<string | undefined>(home?.siteId);
  const hintId = useId();
  const isKind = parentLabel !== undefined;
  const current = home?.siteId;
  // The draft starts over after a change; the select follows the saved home until another is picked.
  const [seen, setSeen] = useState(current);
  if (seen !== current) {
    setSeen(current);
    setChoice(current);
  }
  const editable = canShare && !isKind;
  const target = choice === undefined ? undefined : nameOfId(choice);
  const familyNote = kindCount > 0 ? ` ${t('models.inheritance.scopeCascades', { count: kindCount })}` : '';
  const title =
    choice === undefined
      ? t('sharedEntries.home.clearTitle', { label })
      : t('sharedEntries.home.setTitle', { label, workspace: target ?? '' });
  const description =
    choice === undefined
      ? t('sharedEntries.home.clearDescription', { workspace: home?.name ?? '' })
      : t('sharedEntries.home.setDescription', { workspace: target ?? '' });
  return (
    <PanelSection title={t('sharedEntries.home.title')}>
      <SelectControl
        id="definition-home"
        label={t('sharedEntries.home.label')}
        hint={t('sharedEntries.home.hint')}
        description={isKind ? t('sharedEntries.home.kindNote', { model: parentLabel }) : undefined}
        value={choice}
        options={choices}
        unsetLabel={t('sharedEntries.home.eachWorkspace')}
        onChange={setChoice}
        disabled={!editable || blocked || locked}
      />
      {editable ? (
        <div className="flex items-center gap-1">
          <InlineConfirm
            tone="default"
            title={title}
            description={`${description}${familyNote}`}
            confirmLabel={t('sharedEntries.home.apply')}
            pendingLabel={t('common.saving')}
            onConfirm={() => changeHome(choice ?? null)}
            trigger={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={choice === current || blocked || locked}
                aria-describedby={blocked ? hintId : undefined}
              >
                {t('sharedEntries.home.apply')}
              </Button>
            }
          />
          {blocked ? (
            <InfoHint about={t('sharedEntries.home.apply')} id={hintId}>
              {t('models.scope.blocked')}
            </InfoHint>
          ) : null}
        </div>
      ) : null}
      {inUse ? <InUse inUse={inUse} nameOf={nameOfKey} /> : null}
    </PanelSection>
  );
};
