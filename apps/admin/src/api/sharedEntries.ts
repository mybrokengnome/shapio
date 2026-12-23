import {
  SHARED_ENTRY_ERROR_CODES,
  ShapioApiError,
  type EntryReferencedDetails,
  type HomeInUseDetails,
  type OtherWorkspaceReferrers,
  type SetHomeInput,
} from '@shapio/client';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isRecord } from '@/fields/helpers/values';
import { adminApi } from './client';
import { invalidateAllEntries } from './content';
import { withCsrf } from './csrf';
import { queryKeys } from './queryKeys';

/**
 * Shared entries: a shared content type's home workspace, where its entries live and
 * are edited; every other workspace reads the published ones. Types and calls come from `@shapio/client`;
 * this module adds the error readers and the query hooks.
 */

const isHomeInUseDetails = (details: unknown): details is HomeInUseDetails =>
  isRecord(details) &&
  (details.reason === 'entriesElsewhere' || details.reason === 'linkedFromElsewhere') &&
  typeof details.entries === 'number';

/** The details of a 409 `HOME_IN_USE` answer; undefined for any other error. */
export const homeInUseOf = (error: unknown): HomeInUseDetails | undefined =>
  error instanceof ShapioApiError &&
  error.code === SHARED_ENTRY_ERROR_CODES.homeInUse &&
  isHomeInUseDetails(error.details)
    ? error.details
    : undefined;

/** The other-workspace links of a 409 `ENTRY_REFERENCED` answer (none when absent or another error). */
export const otherWorkspaceLinksOf = (error: unknown): OtherWorkspaceReferrers | undefined => {
  if (!(error instanceof ShapioApiError) || error.code !== 'ENTRY_REFERENCED' || !isRecord(error.details)) {
    return undefined;
  }
  const other = (error.details as EntryReferencedDetails).otherWorkspaces;
  return isRecord(other) && typeof other.entries === 'number' && other.entries > 0 ? other : undefined;
};

/**
 * Sets, moves, or clears the home of a shared content type (409 `HOME_IN_USE`, 409 `SCHEMA_VERSION_CONFLICT`,
 * 400 `HOME_NOT_ALLOWED` come back to the caller). Everything read through the schema and every entry list
 * moves with it, and `me` is read again: a type homed elsewhere is read-only here.
 */
export const useSetHome = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['schema', 'home'],
    meta: { silent: true },
    mutationFn: ({ id, input }: { id: string; input: SetHomeInput }) =>
      withCsrf(() => adminApi.models.setHome(id, input)),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.schema.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.me }),
        invalidateAllEntries(queryClient),
      ]),
  });
};

/**
 * Who links to an entry, each linking entry shown in `locale` when it links from it: "Linked from" and the
 * unpublish and delete confirmations of a shared entry in its home read the same query.
 */
const entryReferrersQueryOptions = (modelKey: string, id: string, locale: string | undefined) =>
  queryOptions({
    queryKey: queryKeys.content.referrers(modelKey, id, locale),
    queryFn: () => adminApi.content.referrers(modelKey, id, locale ? { locale } : {}),
    meta: { silent: true },
  });

export const useEntryReferrers = (
  modelKey: string,
  id: string | undefined,
  locale: string | undefined,
  enabled: boolean,
) =>
  useQuery({
    ...entryReferrersQueryOptions(modelKey, id ?? '', locale),
    enabled: enabled && id !== undefined,
  });
