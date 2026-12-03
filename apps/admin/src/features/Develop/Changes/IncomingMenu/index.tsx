import { Link } from '@tanstack/react-router';
import { ChevronDown, Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useEnvironments } from '@/api/environments';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

/**
 * The way to the sets shipped on an upstream instance: one button for a single environment, a menu for
 * several, nothing when the workspace has none turned on.
 */
export const IncomingMenu = () => {
  const { t } = useTranslation();
  const environments = (useEnvironments().data ?? []).filter((environment) => environment.enabled);
  const [only] = environments;
  if (!only) {
    return null;
  }
  if (environments.length === 1) {
    return (
      <Button variant="outline" asChild>
        <Link to="/changes/incoming/$environmentId" params={{ environmentId: only.id }}>
          <Download aria-hidden="true" />
          {t('incoming.title', { name: only.name })}
        </Link>
      </Button>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline">
          <Download aria-hidden="true" />
          {t('publishing.environments.incoming')}
          <ChevronDown aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {environments.map((environment) => (
          <DropdownMenuItem key={environment.id} asChild>
            <Link to="/changes/incoming/$environmentId" params={{ environmentId: environment.id }}>
              {t('incoming.fromNamed', { name: environment.name })}
            </Link>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
