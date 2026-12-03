import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';

type RerunButtonProps = { onRerun: () => void };

/** Runs the dry run again, on an item whose overwrite choice the plan calls out of date. */
export const RerunButton = ({ onRerun }: RerunButtonProps) => {
  const { t } = useTranslation();
  return (
    <Button type="button" variant="outline" size="sm" onClick={onRerun}>
      <RefreshCw aria-hidden="true" />
      {t('incoming.runAgain')}
    </Button>
  );
};
