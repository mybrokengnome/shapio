import type { IncomingChangeSet, Promotion } from '@shapio/client';
import { useTranslation } from 'react-i18next';
import { StatusChip } from '@/components/StatusChip';
import { PROMOTION_STATUS_DISPLAY } from '../constants';

type RowStatusProps = {
  set: Pick<IncomingChangeSet, 'pulled'>;
  /** The newest pull of this set from this environment, if any. */
  latest: Promotion | undefined;
};

/**
 * Pulled here already (and shipped here, once its set shipped), nothing to change here, a pull under way or
 * how the last one ended, or "Not pulled".
 */
export const RowStatus = ({ set, latest }: RowStatusProps) => {
  const { t } = useTranslation();
  if (set.pulled) {
    return set.pulled.status === 'shipped' ? (
      <StatusChip tone="success" size="sm" label={t('incoming.shippedHere')} />
    ) : (
      <StatusChip tone="neutral" size="sm" label={t('incoming.pulled')} />
    );
  }
  if (latest?.status === 'done' && latest.nothingToChange) {
    return <StatusChip tone="muted" size="sm" label={t('incoming.nothingToChange')} />;
  }
  if (latest && latest.status !== 'done') {
    const display = PROMOTION_STATUS_DISPLAY[latest.status];
    return <StatusChip tone={display.tone} size="sm" label={t(display.labelKey)} />;
  }
  return <StatusChip tone="muted" size="sm" label={t('incoming.notPulled')} />;
};
