import type { EntryReferrer, OtherWorkspaceReferrers } from '@shapio/client';
import type { ModelDefinition } from '@shapio/schema';
import { Link } from '@tanstack/react-router';
import { Link2 } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { shortId } from '@/fields/helpers/titles';
import { OtherWorkspaces } from './OtherWorkspaces';

type ReferencedAlertProps = {
  referrers: readonly EntryReferrer[];
  /** Linking entries the person may not view: counted, never named. */
  hidden: number;
  /** Entries of other workspaces linking to this shared entry: a count, per workspace for every-workspace admins. */
  otherWorkspaceLinks?: OtherWorkspaceReferrers;
  models: ReadonlyMap<string, ModelDefinition>;
  onDismiss: () => void;
};

/**
 * Why an entry can't be deleted (409 ENTRY_REFERENCED): the entries that still link to it, as links, how many
 * more the person can't view, and for a shared entry how many entries of other workspaces link to it (never
 * which). It scrolls into view when it appears, since the side panel sits below the fields on narrow screens.
 */
export const ReferencedAlert = ({
  referrers,
  hidden,
  otherWorkspaceLinks,
  models,
  onDismiss,
}: ReferencedAlertProps) => {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  const unique = referrers.filter(
    (referrer, index) => referrers.findIndex((other) => other.entryId === referrer.entryId) === index,
  );
  return (
    <Alert ref={ref} variant="destructive">
      <Link2 aria-hidden="true" />
      <AlertTitle>{t('content.referenced.title')}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>
          {unique.length > 0
            ? t('content.referenced.description')
            : hidden > 0
              ? t('content.referenced.onlyHidden', { count: hidden })
              : otherWorkspaceLinks
                ? t('sharedEntries.referenced.onlyElsewhere', { count: otherWorkspaceLinks.entries })
                : t('content.referenced.description')}
        </p>
        {unique.length > 0 ? (
          <ul className="space-y-1">
            {unique.map((referrer) => {
              const model = models.get(referrer.modelId);
              return (
                <li key={referrer.entryId}>
                  {model ? (
                    <Link
                      to="/content/$modelKey/$entryId"
                      params={{ modelKey: model.apiKey, entryId: referrer.entryId }}
                      search={model.localized ? { locale: referrer.locale } : {}}
                      className="font-semibold underline underline-offset-4"
                    >
                      {t('content.referenced.entry', { model: model.label, id: shortId(referrer.entryId) })}
                    </Link>
                  ) : (
                    t('content.referenced.unknown', { id: shortId(referrer.entryId) })
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
        {unique.length > 0 && hidden > 0 ? <p>{t('content.referenced.hidden', { count: hidden })}</p> : null}
        {otherWorkspaceLinks ? (
          <OtherWorkspaces links={otherWorkspaceLinks} also={unique.length > 0 || hidden > 0} />
        ) : null}
        <Button type="button" size="sm" variant="outline" onClick={onDismiss}>
          {t('common.close')}
        </Button>
      </AlertDescription>
    </Alert>
  );
};
