import type { PromotedFrom } from '@shapio/client';
import { useTranslation } from 'react-i18next';
import { cn } from '@/helpers/cn';
import { chainOf, hopPlace } from '../helpers/provenance';

type ProvenanceProps = { promotedFrom: PromotedFrom; className?: string };

/** Where a set came from and every instance it passed through on the way, origin first. */
export const Provenance = ({ promotedFrom, className }: ProvenanceProps) => {
  const { t } = useTranslation();
  return (
    <ol aria-label={t('incoming.provenance')} className={cn('space-y-0.5 text-meta', className)}>
      {chainOf(promotedFrom).map((hop, index) => (
        <li key={`${hop.url}-${hop.changeSetId}`}>
          <span className="font-semibold">{index === 0 ? t('incoming.origin') : t('incoming.then')}</span>{' '}
          {t('incoming.hop', {
            place: hopPlace(hop),
            workspace: hop.siteKey,
            title: hop.title,
            snapshot: hop.shippedSeq,
          })}
        </li>
      ))}
    </ol>
  );
};
