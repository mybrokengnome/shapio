import type { RequestFn } from '../request.js';
import { toContentQueryString } from './contentQuery.js';
import type {
  AdminEntry,
  AdminEntryPage,
  ChangeEntryKindInput,
  ContentListQuery,
  ContentTargets,
  ContentTargetsQuery,
  CreateEntryInput,
  EditorManifest,
  EntryHistory,
  EntryKindChange,
  EntryLocalesInput,
  EntryPublishInput,
  ExtensionThemeList,
  RevisionDetail,
  RevisionSummary,
  UpdateEntryInput,
  EntryReferrers,
} from './contentTypes.js';
import { ADMIN_PATHS, withId } from './paths.js';
import { toQueryString } from './query.js';

const modelPath = (modelKey: string) => withId(ADMIN_PATHS.content, modelKey);
const entryPath = (modelKey: string, id: string) => withId(modelPath(modelKey), id);
const revisionsPath = (modelKey: string, id: string) => `${entryPath(modelKey, id)}/revisions`;

/**
 * Content of any model through the generic admin routes (`/api/admin/content/:modelKey`, where `modelKey`
 * is the model's singular API ID for collections too; only the delivery API uses the plural). Drafts are read
 * and written here; publishing is per locale. Writes carry the draft `version` the editor saw and fail with
 * 409 CONTENT_VERSION_CONFLICT (or SCHEMA_CHANGED) when it moved.
 */
export const createContentApi = (request: RequestFn) => ({
  content: {
    list: (modelKey: string, query: ContentListQuery = {}) =>
      request<AdminEntryPage>(`${modelPath(modelKey)}${toContentQueryString(query)}`),
    get: (modelKey: string, id: string, { locale }: { locale?: string } = {}) =>
      request<AdminEntry>(`${entryPath(modelKey, id)}${toQueryString({ locale })}`),
    /** Fully validated (`required` included); 422 CONTENT_INVALID with `details.issues`. */
    create: (modelKey: string, body: CreateEntryInput) =>
      request<AdminEntry>(modelPath(modelKey), { method: 'POST', body }),
    /** Saves a patch of one locale's draft; `autosave` skips `required` and creates no revision. */
    update: (modelKey: string, id: string, body: UpdateEntryInput) =>
      request<AdminEntry>(entryPath(modelKey, id), { method: 'PUT', body }),
    /**
     * 409 ENTRY_REFERENCED (`EntryReferencedDetails`) while other entries point at it: those the caller may
     * not read counted in `hidden`, those of other workspaces in `otherWorkspaces`.
     */
    remove: (modelKey: string, id: string) => request<void>(entryPath(modelKey, id), { method: 'DELETE' }),
    /**
     * Who links to the entry: this workspace's linking entries the caller may read (listed up to 10 per
     * content type, each shown in `locale` when it links from it, and counted per type), and other
     * workspaces' as a count.
     */
    referrers: (modelKey: string, id: string, query: { locale?: string } = {}) =>
      request<EntryReferrers>(`${entryPath(modelKey, id)}/referrers${toQueryString(query)}`),
    duplicate: (modelKey: string, id: string) =>
      request<AdminEntry>(`${entryPath(modelKey, id)}/duplicate`, { method: 'POST' }),
    /** With `expectedVersion`/`expectedVersions`, 409 CONTENT_VERSION_CONFLICT when a draft moved since. */
    publish: (modelKey: string, id: string, body: EntryPublishInput = {}) =>
      request<AdminEntry>(`${entryPath(modelKey, id)}/publish`, { method: 'POST', body }),
    unpublish: (modelKey: string, id: string, body: EntryLocalesInput = {}) =>
      request<AdminEntry>(`${entryPath(modelKey, id)}/unpublish`, { method: 'POST', body }),
    /** What changing the entry's kind would drop, without changing anything. */
    previewKindChange: (modelKey: string, id: string, body: ChangeEntryKindInput) =>
      request<EntryKindChange>(`${entryPath(modelKey, id)}/kind${toQueryString({ dryRun: 1 })}`, {
        method: 'POST',
        body,
      }),
    /**
     * Moves the entry to another kind of its family, dropping the values of fields the target lacks; the
     * answer carries the entry under its new kind. 409 while it is in an open change set or scheduled.
     */
    changeKind: (modelKey: string, id: string, body: ChangeEntryKindInput) =>
      request<EntryKindChange>(`${entryPath(modelKey, id)}/kind`, { method: 'POST', body }),
    revisions: async (modelKey: string, id: string, { locale }: { locale?: string } = {}) =>
      (
        await request<{ items: RevisionSummary[] }>(
          `${revisionsPath(modelKey, id)}${toQueryString({ locale })}`,
        )
      ).items,
    /** Revisions with their authors' names, and the entry's publications (who published, when, how). */
    history: (modelKey: string, id: string, { locale }: { locale?: string } = {}) =>
      request<EntryHistory>(`${revisionsPath(modelKey, id)}${toQueryString({ locale })}`),
    revision: (modelKey: string, id: string, revisionId: string) =>
      request<RevisionDetail>(withId(revisionsPath(modelKey, id), revisionId)),
    /** Brings an older revision back as the new draft of its locale (a new revision). */
    restore: (modelKey: string, id: string, revisionId: string, expectedVersion: number) =>
      request<AdminEntry>(`${withId(revisionsPath(modelKey, id), revisionId)}/restore`, {
        method: 'POST',
        body: { expectedVersion },
      }),
    /**
     * Entries a relation field to an interface or any entry may point at, across the models the caller may
     * read, or with `ids` the labels and models of a stored value. 403 when no model is
     * readable.
     */
    targets: ({ types, ids, ...query }: ContentTargetsQuery) =>
      request<ContentTargets>(
        `${ADMIN_PATHS.contentTargets}${toQueryString({
          ...query,
          types: types && types.length > 0 ? types.join(',') : undefined,
          ids: ids && ids.length > 0 ? ids.join(',') : undefined,
        })}`,
      ),
  },
  extensions: {
    /** Custom field editors the project installed (`shapio.config` + `extensions/editors/*.js`). */
    editors: () => request<EditorManifest>(ADMIN_PATHS.editorManifest),
    /** Admin color themes the project declares (`shapio.config` `themes`). Public: no session needed. */
    themes: () => request<ExtensionThemeList>(ADMIN_PATHS.extensionThemes),
  },
});
