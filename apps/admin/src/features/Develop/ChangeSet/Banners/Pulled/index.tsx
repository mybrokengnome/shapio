import type { ChangeSet } from '@shapio/client';
import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { formatBytes } from '@/features/Media/helpers/formatBytes';
import { formatRelativeTime } from '@/helpers/formatDate';
import { directUpstreamOf, hopPlace } from '../../../Incoming/helpers/provenance';
import { Provenance } from '../../../Incoming/Provenance';

type PulledProps = { set: Pick<ChangeSet, 'promotedFrom' | 'createdAt' | 'stagedMediaBytes'> };

/**
 * On a set pulled from another instance: the environment it was pulled through, the upstream workspace, set
 * and snapshot, when it was pulled (the pull created the set), the copied files it holds until it ships, and,
 * when it passed through more than one instance, its whole chain from the origin. Nothing for any other set.
 */
export const Pulled = ({ set }: PulledProps) => {
  const { t } = useTranslation();
  const { promotedFrom } = set;
  if (!promotedFrom) {
    return null;
  }
  const upstream = directUpstreamOf(promotedFrom);
  return (
    <Alert variant="info" role="status">
      <Download aria-hidden="true" />
      <AlertTitle>
        {t('incoming.banner.title', { environment: hopPlace(upstream), workspace: upstream.siteKey })}
      </AlertTitle>
      <AlertDescription className="space-y-2">
        <p>
          {t('incoming.banner.upstreamSet', { title: upstream.title, snapshot: upstream.shippedSeq })}{' '}
          {t('incoming.banner.pulledAt', { at: formatRelativeTime(set.createdAt) })}
          {set.stagedMediaBytes ? (
            <> {t('incoming.banner.staged', { size: formatBytes(set.stagedMediaBytes) })}</>
          ) : null}
        </p>
        {promotedFrom.via.length > 0 ? <Provenance promotedFrom={promotedFrom} /> : null}
      </AlertDescription>
    </Alert>
  );
};
