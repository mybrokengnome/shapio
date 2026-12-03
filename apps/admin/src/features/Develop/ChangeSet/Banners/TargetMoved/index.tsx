import { Link } from '@tanstack/react-router';
import { GitCompare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { useArrivedPull } from '../../hooks/useArrivedPull';

const LINK_CLASSES = 'font-semibold text-link underline-offset-4 hover:underline';

type TargetMovedProps = {
  changeSetId: string;
  /** The server's sentence (which entries moved). */
  message: string;
};

/**
 * The ship was refused because entries a pulled item expected changed on this workspace since the pull. The
 * set stays open: run the dry run again to see what changed, then pull again or make those entries match.
 */
export const TargetMoved = ({ changeSetId, message }: TargetMovedProps) => {
  const { t } = useTranslation();
  const pull = useArrivedPull(changeSetId);
  const environmentId = pull?.environmentId ?? null;
  return (
    <Alert variant="warning">
      <GitCompare aria-hidden="true" />
      <AlertTitle>{t('changes.review.targetMovedTitle')}</AlertTitle>
      <AlertDescription className="space-y-1">
        {message ? <p>{message}</p> : null}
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
