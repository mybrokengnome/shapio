import type { PromotionPlan, PromotionRefusedRight } from '@shapio/client';
import { Link } from '@tanstack/react-router';
import { AlertTriangle, Ban, Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { OlderClientsAck } from '@/features/Models/Builder/ReviewSheet/OlderClientsAck';
import { MEDIA_CONFLICT_KEYS } from '../../constants';
import type { PlanBlockers } from '../../helpers/planState';

const LINK_CLASSES = 'font-semibold text-link underline-offset-4 hover:underline';

/** The refusal of a content type the caller may not read in full (`{ kind: 'model', action: 'read' }`). */
const isReadAll = (refused: PromotionRefusedRight) => refused.kind === 'model' && refused.action === 'read';

type NoticesProps = { plan: PromotionPlan; blockers: PlanBlockers };

/**
 * What the dry run found that matters before pulling: rights the puller lacks (with how many entries are of
 * content types they can't read in full, which the plan shows nothing else of), conflicts to fix here first,
 * edits made here that only an overwrite replaces, what shipping will ask for, and open sets that touch the
 * same definitions.
 */
export const Notices = ({ plan, blockers }: NoticesProps) => {
  const { t } = useTranslation();
  const filenames = new Map(plan.media.files.map((file) => [file.assetId, file.filename]));
  const conflicts = [
    blockers.definitions ? t('incoming.blockers.definitions', { count: blockers.definitions }) : '',
    blockers.entries ? t('incoming.blockers.entries', { count: blockers.entries }) : '',
    ...plan.media.conflicts.map((conflict) =>
      t('incoming.media.conflict', {
        filename: filenames.get(conflict.assetId) ?? conflict.assetId,
        reason: t(MEDIA_CONFLICT_KEYS[conflict.reason]),
      }),
    ),
  ].filter(Boolean);
  const asks = [
    plan.acknowledgements.breaking ? t('incoming.asks.breaking') : '',
    plan.acknowledgements.destructive ? t('incoming.asks.destructive') : '',
  ].filter(Boolean);
  // One row per set and definition it touches: each set once.
  const openSets = [
    ...new Map(plan.target.openSetsTouchingSameDefinitions.map((set) => [set.id, set])).values(),
  ];
  return (
    <>
      {plan.permissions.refused.length > 0 || blockers.restricted > 0 ? (
        <Alert variant="destructive">
          <Ban aria-hidden="true" />
          <AlertTitle>{t('incoming.refused.title')}</AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-0.5 pl-4">
              {plan.permissions.refused.map((refused, index) => (
                <li key={`${refused.kind}-${refused.id ?? ''}-${refused.action}-${index}`}>
                  {isReadAll(refused) ? t('incoming.refused.readAll') : refused.message}
                </li>
              ))}
              {blockers.restricted > 0 ? (
                <li>{t('incoming.refused.restricted', { count: blockers.restricted })}</li>
              ) : null}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
      {conflicts.length > 0 ? (
        <Alert variant="warning">
          <AlertTriangle aria-hidden="true" />
          <AlertTitle>{t('incoming.blockers.title')}</AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-0.5 pl-4">
              {conflicts.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
      {blockers.unchosenDefinitions > 0 ? (
        <Alert variant="warning" role="status">
          <AlertTriangle aria-hidden="true" />
          <AlertDescription>
            {t('incoming.blockers.unchosenDefinitions', { count: blockers.unchosenDefinitions })}
          </AlertDescription>
        </Alert>
      ) : null}
      {blockers.unchosen > 0 ? (
        <Alert variant="warning" role="status">
          <AlertTriangle aria-hidden="true" />
          <AlertDescription>{t('incoming.blockers.unchosen', { count: blockers.unchosen })}</AlertDescription>
        </Alert>
      ) : null}
      {asks.length > 0 ? (
        <Alert variant="info">
          <Info aria-hidden="true" />
          <AlertTitle>{t('incoming.asks.title')}</AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-0.5 pl-4">
              {asks.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            {plan.acknowledgements.breaking ? <OlderClientsAck olderClients={plan.olderClients} /> : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {openSets.length > 0 ? (
        <Alert variant="info">
          <Info aria-hidden="true" />
          <AlertDescription>
            <p>
              {t('incoming.openSets')}{' '}
              {openSets.map((set, index) => (
                <span key={set.id}>
                  {index > 0 ? ', ' : ''}
                  <Link to="/changes/$changeSetId" params={{ changeSetId: set.id }} className={LINK_CLASSES}>
                    {set.title}
                  </Link>
                </span>
              ))}
            </p>
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
};
