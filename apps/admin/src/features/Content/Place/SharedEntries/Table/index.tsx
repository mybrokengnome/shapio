import type { AdminEntryListItem, ContentSort } from '@shapio/client';
import type { FieldDefinition, ResolvedModelDefinition } from '@shapio/schema';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { RowTitle } from '@/components/RowTitle';
import {
  Table as TableRoot,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { labelOf } from '@/fields/helpers/titles';
import { cn } from '@/helpers/cn';
import { workspaceContentUrl } from '@/helpers/sharedEntries';
import type { SharedEntryHome } from '@/hooks/useSharedEntryHomes';
import { isSortableField } from '../../../helpers/filterOperators';
import { Cell } from '../../Cell';
import { SortHeader } from '../../EntryTable/SortHeader';
import { Updated } from '../../Updated';

type TableProps = {
  home: SharedEntryHome;
  items: readonly AdminEntryListItem[];
  /** The chosen field columns (the title column, when chosen, carries the link). */
  columns: readonly FieldDefinition[];
  titleColumn: FieldDefinition | undefined;
  /** A row's own kind, by its singular API ID; shown when the type has kinds. */
  kindOf: (modelKey: string) => ResolvedModelDefinition;
  showKind: boolean;
  locale: string | null;
  sort: ContentSort | undefined;
  onSortChange: (sort: ContentSort) => void;
};

/**
 * The home's published entries, read-only: no selection, no row actions, no status (all are published). A
 * row's title opens the entry in its home for admins who work there, and is plain text otherwise.
 */
export const Table = ({
  home,
  items,
  columns,
  titleColumn,
  kindOf,
  showKind,
  locale,
  sort,
  onSortChange,
}: TableProps) => {
  const { t } = useTranslation();
  const ariaSort = (field: string) =>
    sort?.field === field ? (sort.direction === 'asc' ? 'ascending' : 'descending') : undefined;
  const header = (field: string, label: string, sortable: boolean): ReactNode =>
    sortable ? <SortHeader label={label} field={field} sort={sort} onSortChange={onSortChange} /> : label;
  return (
    <TableRoot>
      <TableHeader>
        <TableRow>
          {titleColumn ? null : <TableHead className="pl-4">{t('place.list.entry')}</TableHead>}
          {columns.map((field, index) => (
            <TableHead
              key={field.id}
              aria-sort={ariaSort(field.apiKey)}
              className={cn(index === 0 && titleColumn !== undefined && 'pl-4')}
            >
              {header(field.apiKey, field.label, isSortableField(field))}
            </TableHead>
          ))}
          {showKind ? <TableHead>{t('place.list.kind')}</TableHead> : null}
          <TableHead aria-sort={ariaSort('updatedAt')} className="pr-4">
            {header('updatedAt', t('place.list.updatedAt'), true)}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((item) => {
          const kind = kindOf(item.model);
          const label = labelOf(kind, item, t('content.untitled'));
          const title = home.canOpen ? (
            <RowTitle asChild className="truncate">
              <a href={workspaceContentUrl(home.key, { modelKey: kind.apiKey, entryId: item.id, locale })}>
                {label}
              </a>
            </RowTitle>
          ) : (
            <RowTitle className="truncate">{label}</RowTitle>
          );
          return (
            <TableRow key={item.id}>
              {titleColumn ? null : <TableCell className="max-w-96 pl-4">{title}</TableCell>}
              {columns.map((field, index) => (
                <TableCell
                  key={field.id}
                  className={cn(
                    'max-w-72 whitespace-normal',
                    index === 0 && titleColumn !== undefined && 'pl-4',
                  )}
                >
                  {field === titleColumn ? title : <Cell field={field} value={item.data[field.apiKey]} />}
                </TableCell>
              ))}
              {showKind ? <TableCell className="max-w-48 truncate">{kind.label}</TableCell> : null}
              <TableCell className="pr-4">
                <Updated at={item.updatedAt} />
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </TableRoot>
  );
};
