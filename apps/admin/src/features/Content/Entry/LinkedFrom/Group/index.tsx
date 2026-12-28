import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { RowTitle } from '@/components/RowTitle';
import { EntryStatusChip } from '../../../EntryStatusChip';
import type { LinkedFromGroup } from '../../helpers/linkedFrom';

type GroupProps = { group: LinkedFromGroup };

/** One content type's linking entries: a heading with the count, a link to each, "and N more". */
export const Group = ({ group: { model, entries, total } }: GroupProps) => {
  const { t } = useTranslation();
  const more = total - entries.length;
  return (
    <div className="space-y-1">
      <h4 className="pt-2 text-sm font-semibold">
        {model.kind === 'singleton'
          ? model.label
          : t('entry.links.group', { type: model.label, count: total })}
      </h4>
      <ul>
        {entries.map((entry) => (
          <li key={entry.entryId} className="flex min-h-8 items-center justify-between gap-3 text-sm">
            <RowTitle asChild className="min-w-0 truncate">
              <Link
                to="/content/$modelKey/$entryId"
                params={{ modelKey: model.apiKey, entryId: entry.entryId }}
                search={model.localized ? { locale: entry.locale } : {}}
              >
                {entry.title ?? t('content.untitled')}
              </Link>
            </RowTitle>
            {model.draftAndPublish ? <EntryStatusChip status={entry.status} size="sm" /> : null}
          </li>
        ))}
      </ul>
      {more > 0 ? (
        <p className="text-meta text-muted-foreground">{t('entry.links.more', { count: more })}</p>
      ) : null}
    </div>
  );
};
