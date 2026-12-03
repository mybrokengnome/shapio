import type { RequestFn } from '../request.js';
import { ADMIN_PATHS, withId } from './paths.js';
import { toQueryString } from './query.js';
import type { SchemaApplyInput, SchemaApplyResult, SchemaExport } from './schemaSyncTypes.js';
import type {
  ChangeOutcome,
  ChangeScopeInput,
  ChangeScopeOutcome,
  CreateDefinitionInput,
  CreateLocaleInput,
  DefinitionCategory,
  DefinitionPayload,
  DefinitionDetail,
  DefinitionScope,
  DefinitionListItem,
  DefinitionRevision,
  DefinitionRevisionDetail,
  DeleteLocaleResult,
  Locale,
  PlanPreview,
  PlanUpdateInput,
  SchemaChangeJob,
  SchemaSettings,
  SchemaSummary,
  SetDefaultLocaleResult,
  SetHomeInput,
  SetHomeOutcome,
  UpdateDefinitionInput,
  UpdateLocaleInput,
  UpdateSchemaSettingsInput,
} from './schemaTypes.js';

const DEFINITION_PATHS = {
  model: ADMIN_PATHS.models,
  component: ADMIN_PATHS.components,
  interface: ADMIN_PATHS.interfaces,
} as const satisfies Record<DefinitionCategory, string>;

/** Models (collections and singletons), components and interfaces share one set of endpoints, each under its own base. */
export const createDefinitionApi = (request: RequestFn, category: DefinitionCategory) => {
  const base = DEFINITION_PATHS[category];
  return {
    /** The workspace's view (shared definitions and its own); `{ scope: 'network' }` lists the shared ones. */
    list: async (options: { scope?: DefinitionScope } = {}) =>
      (await request<{ items: DefinitionListItem[] }>(`${base}${toQueryString(options)}`)).items,
    get: (id: string) => request<DefinitionDetail>(withId(base, id)),
    /** Creates and activates a definition (`pending` when prerequisites must run first). */
    create: (body: CreateDefinitionInput) => request<ChangeOutcome>(base, { method: 'POST', body }),
    /** Plan preview of a create: classification and impact, nothing written. */
    planCreate: (definition: DefinitionPayload, scope?: DefinitionScope) =>
      request<PlanPreview>(`${base}/plan`, {
        method: 'POST',
        body: scope ? { definition, scope } : { definition },
      }),
    /** Shares a definition with all workspaces, or keeps it on one (needs schema.create on every workspace). */
    changeScope: (id: string, body: ChangeScopeInput) =>
      request<ChangeScopeOutcome>(`${withId(base, id)}/scope`, { method: 'PUT', body }),
    /** Changes a definition; 409 SCHEMA_VERSION_CONFLICT when `expectedVersion` is stale. */
    update: (id: string, body: UpdateDefinitionInput) =>
      request<ChangeOutcome>(withId(base, id), { method: 'PUT', body }),
    planUpdate: (id: string, body: PlanUpdateInput) =>
      request<PlanPreview>(`${withId(base, id)}/plan`, { method: 'POST', body }),
    /**
     * Soft delete: entries are kept and reappear if the definition is applied again. Removing the API is a
     * breaking change: without `acknowledgeBreaking` the server answers 409 SCHEMA_CHANGE_NOT_ACKNOWLEDGED.
     */
    remove: (id: string, expectedVersion: number, options: { acknowledgeBreaking?: boolean } = {}) =>
      request<ChangeOutcome>(
        `${withId(base, id)}${toQueryString({ expectedVersion, acknowledgeBreaking: options.acknowledgeBreaking || undefined })}`,
        { method: 'DELETE' },
      ),
    revisions: async (id: string) =>
      (await request<{ items: DefinitionRevision[] }>(`${withId(base, id)}/revisions`)).items,
    revision: (id: string, revisionId: string) =>
      request<DefinitionRevisionDetail>(withId(`${withId(base, id)}/revisions`, revisionId)),
    changes: async (id: string) =>
      (await request<{ items: SchemaChangeJob[] }>(`${withId(base, id)}/changes`)).items,
  };
};

/** Schema-wide endpoints: the version summary, planned-change status, the read-only lock, locales. */
export const createSchemaApi = (request: RequestFn) => ({
  models: {
    ...createDefinitionApi(request, 'model'),
    /**
     * Sets, moves, or clears (`siteId: null`) the home workspace of a shared content type's entries. Needs
     * schema rights on every workspace, as a scope change. 409 `HOME_IN_USE` while entries elsewhere hold it
     * back; 400 `HOME_NOT_ALLOWED` on a kind, a component, or an interface.
     */
    setHome: (id: string, body: SetHomeInput) =>
      request<SetHomeOutcome>(`${withId(ADMIN_PATHS.models, id)}/home`, { method: 'PUT', body }),
  },
  components: createDefinitionApi(request, 'component'),
  interfaces: createDefinitionApi(request, 'interface'),
  schema: {
    /** The global schema version and every visible definition's version (cheap; poll it for changes). */
    summary: () => request<SchemaSummary>(ADMIN_PATHS.schema),
    change: (changeId: string) => request<SchemaChangeJob>(withId(ADMIN_PATHS.schemaChanges, changeId)),
    /** Every definition in the pull format, with the schema version they come from (`shapio schema pull`). */
    export: (options: { scope?: DefinitionScope } = {}) =>
      request<SchemaExport>(`${ADMIN_PATHS.schemaExport}${toQueryString(options)}`),
    /** Applies definition files live through the change planner; refuses when the base moved (409). */
    apply: (body: SchemaApplyInput) =>
      request<SchemaApplyResult>(ADMIN_PATHS.schemaApply, { method: 'POST', body }),
    settings: () => request<SchemaSettings>(ADMIN_PATHS.schemaSettings),
    updateSettings: (body: UpdateSchemaSettingsInput) =>
      request<SchemaSettings>(ADMIN_PATHS.schemaSettings, { method: 'PUT', body }),
  },
  locales: {
    list: async () => (await request<{ items: Locale[] }>(ADMIN_PATHS.locales)).items,
    create: (body: CreateLocaleInput) => request<Locale>(ADMIN_PATHS.locales, { method: 'POST', body }),
    update: (code: string, body: UpdateLocaleInput) =>
      request<Locale>(withId(ADMIN_PATHS.locales, code), { method: 'PUT', body }),
    /** A contract change: without `acknowledgeBreaking` the server answers 409 SCHEMA_CHANGE_NOT_ACKNOWLEDGED. */
    setDefault: (code: string, acknowledgeBreaking: boolean) =>
      request<SetDefaultLocaleResult>(`${withId(ADMIN_PATHS.locales, code)}/default`, {
        method: 'POST',
        body: { acknowledgeBreaking },
      }),
    /**
     * Deletes a locale and purges its content. When content exists and `acknowledgeDestructive` is false,
     * the server answers 409 SCHEMA_CHANGE_NOT_ACKNOWLEDGED with `details.plan.impact` (`affectedHeads`,
     * `deletedEntries`, `movedEntries`).
     */
    remove: (code: string, acknowledgeDestructive: boolean) =>
      request<DeleteLocaleResult>(
        `${withId(ADMIN_PATHS.locales, code)}${toQueryString({ acknowledgeDestructive: acknowledgeDestructive || undefined })}`,
        { method: 'DELETE' },
      ),
  },
});
