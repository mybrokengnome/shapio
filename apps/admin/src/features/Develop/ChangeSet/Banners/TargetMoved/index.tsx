import type { ChangeSet, PromotionTargetMovedDetails } from '@shapio/client';
import { Link } from '@tanstack/react-router';
import { GitCompare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { useArrivedPull } from '../../hooks/useArrivedPull';

const LINK_CLASSES = 'font-semibold text-link underline-offset-4 hover:underline';

type TargetMovedProps = {
  set: Pick<ChangeSet, 'id' | 'items'>;
  /** The entry locales the refusal names, and how many more the shipper may not read. */
  moved: PromotionTargetMovedDetails;
};

/** A moved item by its title in the set (else "Untitled", never a raw ID), with its locale. */
const itemLabel = (
  set: TargetMovedProps['set'],
  moved: PromotionTargetMovedDetails['items'][number],
  untitled: string,
) => {
  const item = set.items.find((candidate) => candidate.id === moved.itemId);
  const title = item?.kind === 'entry' ? item.title : null;
  return `${title ?? untitled} (${moved.locale})`;
};

/**
 * The ship was refused because entries a pulled item expected changed on this workspace since the pull. The
 * set stays open: run the dry run again to see what changed, then pull again or make those entries match. The
 * entries the shipper may read are listed; the others are only counted.
 */
export const TargetMoved = ({ set, moved }: TargetMovedProps) => {
  const { t } = useTranslation();
  const pull = useArrivedPull(set.id);
  const environmentId = pull?.environmentId ?? null;
  return (
    <Alert variant="warning">
      <GitCompare aria-hidden="true" />
      <AlertTitle>{t('changes.review.targetMovedTitle')}</AlertTitle>
      <AlertDescription className="space-y-1">
        {moved.items.length > 0 || moved.hidden > 0 ? (
          <ul aria-label={t('changes.review.targetMovedItems')} className="list-disc space-y-0.5 pl-5">
            {moved.items.map((item) => (
              <li key={`${item.itemId}:${item.locale}`}>{itemLabel(set, item, t('content.untitled'))}</li>
            ))}
            {moved.hidden > 0 ? (
              <li>
                {moved.items.length > 0
                  ? t('changes.review.targetMovedHidden', { count: moved.hidden })
                  : t('changes.review.targetMovedHiddenOnly', { count: moved.hidden })}
              </li>
            ) : null}
          </ul>
        ) : null}
        <p>
          {t('changes.review.targetMovedDescription')}
          {environmentId && pull ? (
            <>
              {' '}
              <Link
                to="/changes/incoming/$environmentId"
                params={{ environmentId }}
                search={{ set: pull.upstreamChangeSetId }}
                className={LINK_CLASSES}
              >
                {t('changes.review.targetMovedDryRun')}
              </Link>
            </>
          ) : null}
        </p>
      </AlertDescription>
    </Alert>
  );
};
