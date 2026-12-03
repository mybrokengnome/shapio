import type { VariantProps } from 'class-variance-authority';
import { ArrowUpRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, type buttonVariants } from '@/components/ui/button';
import { workspaceContentUrl } from '@/helpers/sharedEntries';
import type { SharedEntryHome } from '@/hooks/useSharedEntryHomes';

type OpenInHomeProps = {
  home: SharedEntryHome;
  modelKey: string;
  entryId?: string;
  locale?: string | null;
  variant?: VariantProps<typeof buttonVariants>['variant'];
  size?: VariantProps<typeof buttonVariants>['size'];
  className?: string;
};

/**
 * "Open in <home>": the same place or entry in the workspace its shared entries live in, as a plain link (a
 * full navigation: a page load works on one workspace). Nothing for an admin without a role there.
 */
export const OpenInHome = ({
  home,
  modelKey,
  entryId,
  locale,
  variant = 'outline',
  size,
  className,
}: OpenInHomeProps) => {
  const { t } = useTranslation();
  if (!home.canOpen) {
    return null;
  }
  return (
    <Button asChild variant={variant} size={size} className={className}>
      <a href={workspaceContentUrl(home.key, { modelKey, entryId, locale })}>
        <ArrowUpRight aria-hidden="true" />
        {t('sharedEntries.openIn', { workspace: home.name })}
      </a>
    </Button>
  );
};
