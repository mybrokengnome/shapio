import {
  SHARED_ENTRY_ERROR_CODES,
  ShapioApiError,
  type EntryReferencedDetails,
  type EntryReferrer,
  type OtherWorkspaceReferrers,
  type SetHomeInput,
} from '@shapio/client';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isRecord } from '@/fields/helpers/values';
import { adminApi, apiClient } from './client';
import { invalidateAllEntries } from './content';
import { withCsrf } from './csrf';
import { queryKeys } from './queryKeys';

/**
 * Shared entries (plan shared-content): a shared content type's home workspace, where its entries live and
 * are edited; every other workspace reads the published ones. The types come from `@shapio/client`; what it
 * lacks yet (the referrers call and the `HOME_IN_USE` details) is kept here.
 */

/** `GET /api/admin/content/:modelKey/:id/referrers`; not on `@shapio/client` yet. */
export type EntryReferrers = { referrers: EntryReferrer[]; otherWorkspaces: OtherWorkspaceReferrers };

/** Why a home can't be set, moved, or cleared: the details of 409 `HOME_IN_USE`; not on `@shapio/client` yet. */
export type HomeInUse = {
  reason: 'entriesElsewhere' | 'linkedFromElsewhere';
  entries: number;
  /** Per workspace, only for admins who see every workspace (`key` null for one deleted meanwhile). */
  sites?: Array<{ siteId: string; key: string | null; entries: number }>;
};

/**
 * A home workspace a snapshot number reads shared entries from, at the home's number (`key` and `name` null once
 * the home was deleted). `@shapio/client` still types a single `home`; the API sends `homes`.
 */
export type SnapshotHome = { id: string; key: string | null; name: string | null; snapshot: number };

/** The homes a ledger row names: the one that changed on a `shared` number, or every home a number reads. */
export const snapshotHomesOf = (snapshot: object): SnapshotHome[] => {
  const homes: unknown = 'homes' in snapshot ? snapshot.homes : undefined;
  return Array.isArray(homes)
    ? homes.filter(
        (home): home is SnapshotHome =>
          isRecord(home) && typeof home.id === 'string' && typeof home.snapshot === 'number',
      )
    : [];
};

const CONTENT_PATH = '/api/admin/content';

const fetchReferrers = (modelKey: string, id: string) =>
  apiClient.request<EntryReferrers>(
    `${CONTENT_PATH}/${encodeURIComponent(modelKey)}/${encodeURIComponent(id)}/referrers`,
  );

const isHomeInUseDetails = (details: unknown): details is HomeInUse =>
  isRecord(details) &&
  (details.reason === 'entriesElsewhere' || details.reason === 'linkedFromElsewhere') &&
  typeof details.entries === 'number';

/** The details of a 409 `HOME_IN_USE` answer; undefined for any other error. */
export const homeInUseOf = (error: unknown): HomeInUse | undefined =>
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

/** Who links to an entry, for the unpublish and delete confirmations of a shared entry in its home. */
export const entryReferrersQueryOptions = (modelKey: string, id: string) =>
  queryOptions({
    queryKey: queryKeys.content.referrers(modelKey, id),
    queryFn: () => fetchReferrers(modelKey, id),
    meta: { silent: true },
  });

export const useEntryReferrers = (modelKey: string, id: string | undefined, enabled: boolean) =>
  useQuery({ ...entryReferrersQueryOptions(modelKey, id ?? ''), enabled: enabled && id !== undefined });
