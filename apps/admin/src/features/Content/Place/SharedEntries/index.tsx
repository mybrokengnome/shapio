import type { Locale } from '@shapio/client';
import type { ResolvedModelDefinition } from '@shapio/schema';
import { Search, Share2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '@/components/EmptyState';
import { ErrorState } from '@/components/ErrorState';
import { LoadingState } from '@/components/LoadingState';
import { Page } from '@/components/Page';
import { PageHeader } from '@/components/PageHeader';
import { PagePager } from '@/components/PagePager';
import { StatusChip } from '@/components/StatusChip';
import { TableCard } from '@/components/TableCard';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Input } from '@/components/ui/input';
import { liveFields } from '@/fields/helpers/formValues';
import { isSearchable, titleFieldOf } from '@/fields/helpers/titles';
import { useSearchInput } from '@/hooks/useSearchInput';
import type { SharedEntryHome } from '@/hooks/useSharedEntryHomes';
import { CONTENT_PAGE_SIZES } from '../../constants';
import { LocaleSelect } from '../../LocaleSelect';
import { OpenInHome } from '../../OpenInHome';
import { useListColumns } from '../hooks/useListColumns';
import type { PlaceKinds } from '../hooks/usePlaceKinds';
import type { usePlaceSearch } from '../hooks/usePlaceSearch';
import { useSharedEntryList } from '../hooks/useSharedEntryList';
import { SortMenu } from '../SortMenu';
import { Table } from './Table';

type SharedEntriesProps = {
  home: SharedEntryHome;
  model: ResolvedModelDefinition;
  /** Entries in the place (the home's published ones); undefined while unknown. */
  count: number | undefined;
  locales: readonly Locale[];
  /** The list's locale; null for models that aren't localized. */
  locale: string | null;
  onLocaleChange: (code: string) => void;
  placeSearch: ReturnType<typeof usePlaceSearch>;
  kinds: PlaceKinds;
};

/**
 * A collection whose shared entries live in another workspace (plan shared-content, D10): the home's published
 * entries, read-only, so editors here can browse what they link to. No New, bulk actions, quick edit, fill-in,
 * row actions, or status filter: the entries are created, edited, and published in the home only.
 */
export const SharedEntries = ({
  home,
  model,
  count,
  locales,
  locale,
  onLocaleChange,
  placeSearch,
  kinds,
}: SharedEntriesProps) => {
  const { t } = useTranslation();
  const { search, setSearch, sort, query } = placeSearch;
  const list = useSharedEntryList(model.apiKey, query);
  const { columns } = useListColumns(model);
  const searchable = isSearchable(model);
  const { text, setText } = useSearchInput(search.q, (q) => setSearch({ q }, { replace: true }));
  const title = titleFieldOf(model);
  const titleColumn = title && columns.includes(title) ? title : undefined;
  const setSort = (next: NonNullable<typeof sort>) => setSearch({ sort: `${next.field}:${next.direction}` });
  const pagination = list.data?.pagination;
  const body = () => {
    if (list.isPending) {
      return <LoadingState rows={5} className="p-4" />;
    }
    if (list.isError) {
      return <ErrorState size="panel" error={list.error} onRetry={() => void list.refetch()} />;
    }
    if (list.data.items.length === 0) {
      return (
        <EmptyState
          size="panel"
          icon={Share2}
          title={
            search.q
              ? t('place.list.emptyFiltered')
              : t('sharedEntries.place.empty', { workspace: home.name, place: model.label })
          }
        />
      );
    }
    return (
      <Table
        home={home}
        items={list.data.items}
        columns={columns}
        titleColumn={titleColumn}
        kindOf={kinds.kindOf}
        showKind={kinds.isFamily}
        locale={locale}
        sort={sort}
        onSortChange={setSort}
      />
    );
  };
  return (
    <Page width="full">
      <PageHeader
        title={model.label}
        badge={<StatusChip tone="muted" label={t('sharedEntries.fromHome', { workspace: home.name })} />}
        meta={count === undefined ? undefined : t('place.count', { count })}
        actions={
          <>
            {locale ? (
              <LocaleSelect
                locales={locales}
                value={locale}
                size="sm"
                className="w-auto min-w-40"
                onChange={onLocaleChange}
              />
            ) : null}
            <OpenInHome home={home} modelKey={model.apiKey} locale={locale} />
          </>
        }
      />
      <Alert variant="info">
        <Share2 aria-hidden="true" />
        <AlertDescription>{t('sharedEntries.place.notice', { workspace: home.name })}</AlertDescription>
      </Alert>
      <TableCard
        toolbar={
          <>
            {searchable ? (
              <div className="relative min-w-48 flex-1">
                <Search
                  aria-hidden="true"
                  className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  type="search"
                  inputSize="sm"
                  value={text}
                  aria-label={t('place.list.search')}
                  placeholder={t('place.list.searchPlaceholder')}
                  className="pl-9"
                  onChange={(event) => setText(event.target.value)}
                />
              </div>
            ) : (
              <div className="flex-1" />
            )}
            <SortMenu fields={liveFields(model.fields)} sort={sort} onSortChange={setSort} />
          </>
        }
        footer={
          pagination && pagination.total > 0 ? (
            <PagePager
              page={pagination.page}
              pageSize={pagination.pageSize}
              total={pagination.total}
              pageSizes={CONTENT_PAGE_SIZES}
              onPageChange={(page) => setSearch({ page }, { resetPage: false })}
              onPageSizeChange={(pageSize) => setSearch({ pageSize })}
            />
          ) : undefined
        }
      >
        {body()}
      </TableCard>
    </Page>
  );
};
