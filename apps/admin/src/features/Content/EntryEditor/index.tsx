import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ErrorState } from '@/components/ErrorState';
import { LoadingState } from '@/components/LoadingState';
import { Page } from '@/components/Page';
import { useSharedEntryHome } from '@/hooks/useSharedEntryHome';
import { EntryFrame } from '../EntryFrame';
import { EntryLoader } from '../EntryLoader';
import { useContentLocales } from '../hooks/useContentLocales';
import { useModelRoute } from '../hooks/useModelRoute';
import { ModelMissing } from '../ModelMissing';
import { SharedEntryElsewhere } from '../SharedEntryElsewhere';

/**
 * `/content/$modelKey/$entryId?locale=`: edit one entry in one locale. An entry of a type whose shared entries
 * live in another workspace is edited there only: it points to its home instead of opening the editor.
 */
export const EntryEditor = () => {
  const { modelKey, entryId } = useParams({ from: '/app/content/$modelKey/$entryId' });
  const search = useSearch({ from: '/app/content/$modelKey/$entryId' });
  const navigate = useNavigate({ from: '/content/$modelKey/$entryId' });
  const { schema, model, error, pending } = useModelRoute(modelKey);
  const locales = useContentLocales(model, search.locale);
  const { home } = useSharedEntryHome(model?.id);
  if (error || locales.error) {
    return <ErrorState error={error ?? locales.error} />;
  }
  if (pending || locales.isPending || !schema) {
    return <LoadingState rows={6} />;
  }
  if (!model) {
    return <ModelMissing modelKey={modelKey} />;
  }
  if (home) {
    return (
      <EntryFrame model={model} modelKey={modelKey}>
        <Page>
          <SharedEntryElsewhere
            home={home}
            modelKey={model.apiKey}
            entryId={entryId}
            locale={locales.current}
          />
        </Page>
      </EntryFrame>
    );
  }
  return (
    <EntryFrame model={model} modelKey={modelKey}>
      <EntryLoader
        schema={schema}
        model={model}
        entryId={entryId}
        locale={locales.current}
        onLocaleChange={(locale) => void navigate({ search: { locale } })}
      />
    </EntryFrame>
  );
};
