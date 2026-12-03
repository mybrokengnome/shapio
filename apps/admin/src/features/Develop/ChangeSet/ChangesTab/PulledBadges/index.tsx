import type { ReviewEntryItem } from '@shapio/client';
import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { StatusChip } from '@/components/StatusChip';
import { Badge } from '@/components/ui/badge';
import { isPulledItem } from '../../../Incoming/helpers/provenance';

type PulledBadgesProps = { item: ReviewEntryItem };

/**
 * On an item a pull brought: "Pulled" (its value comes from the upstream, not this workspace's draft) and,
 * when the dry run chose it, that it overwrites what was published here. Nothing on any other item.
 */
export const PulledBadges = ({ item }: PulledBadgesProps) => {
  const { t } = useTranslation();
  if (!isPulledItem(item)) {
    return null;
  }
  return (
    <>
      <Badge variant="outline">
        <Download aria-hidden="true" />
        {t('incoming.item.pulled')}
      </Badge>
      {item.overwrites ? <StatusChip tone="warning" size="sm" label={t('incoming.item.overwrites')} /> : null}
    </>
  );
};
