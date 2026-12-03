import type { DefinitionLens, FieldDefinition, SeoDefaults } from '@shapio/schema';
import type { Kysely, RawBuilder, Transaction } from 'kysely';
import type { DB } from '../db/types.js';
import type { FieldMask, PermissionEvaluator, Policy, Principal } from '../permissions/types.js';
import { hasUnrestrictedGrant } from '../permissions/unrestrictedGrant.js';
import * as contentQueriesRepository from '../repositories/contentQueries.js';
import * as entriesRepository from '../repositories/entries.js';
import * as mediaAssetsRepository from '../repositories/mediaAssets.js';
import type { SchemaSnapshot } from '../schema/snapshot.js';
import { toAssetViews, type MediaAssetView } from '../services/mediaViews.js';
import {
  compileHeadQuery,
  type HeadQueryMember,
  type HeadRow,
  type HeadSource,
  type LocaleScope,
  type MemberReads,
} from './compiler/compile.js';
import { entryIdIn } from './compiler/conditions.js';
import {
  compileRowFilter,
  everyRowReadMask,
  hidesPrivateComponentFields,
  maskAllows,
  rowReadMask,
} from './compiler/policy.js';
import { populateRelations, type PopulateEnvironment } from './compiler/populate.js';
import { projectData, selectFields } from './compiler/select.js';
import { DEFAULT_RICH_TEXT_MODE, type PopulateTree, type RichTextMode } from './compiler/types.js';
import { familyIdsOf, groupByMember, readableMembers, type ReadMember } from './family.js';
import { readSiteOf, readsElsewhere, rowPrincipalOf } from './homes.js';
import { withItemIdsCached } from './itemIdCache.js';
import { itemIdKeyOf, itemIdScopeOf } from './itemIds.js';
import { readThroughLens } from './lens/read.js';
import { componentFieldShownThroughLens, readableThroughLens } from './lens/write.js';
import { readScopeFor } from './locales.js';
import { mediaIdsOf } from './media.js';
import { resolveModelById, type ContentModel } from './model.js';
import { targetsByModel } from './relations.js';
import { relationTargetFor, targetAcceptsModel, type RelationTarget } from './relationTarget.js';
import { resolveSeoFields, seoFieldsOf } from './seo.js';
import { KINDS_KEY, MODEL_KEY } from './validator/index.js';

/**
 * The read side shared by the admin and delivery APIs: fetching heads under a policy, deciding which
 * relation targets a caller may see, populating, and projecting through the read mask.
 */
type MediaViewDependencies = Parameters<typeof toAssetViews>[0];

export type ReadEnvironment = {
  executor: Kysely<DB> | Transaction<DB>;
  snapshot: SchemaSnapshot;
  permissions: PermissionEvaluator;
  actor: Principal;
  /**
   * The site read from (sites plan §H): heads, relation targets and media never cross it, except the published
   * entries of homed types, read from their homes (`homes`).
   */
  siteId: string;
  /**
   * Homed types read from another workspace, and from where (plan shared-content, D2: `homesFor` in
   * `services/sharedEntryHomes.ts`, live plans in `content/homes.ts`). Absent: every model is read from `siteId`, so shared entries read as
   * missing (closed, never a leak).
   */
  homes?: MemberReads;
  /** Admin reads see draft heads and every relation ID; delivery reads see published content only. */
  audience: 'admin' | 'delivery';
  source: HeadSource;
  /** Requested locale (the default when absent). */
  locale: string | undefined;
  /** Media storage for asset URLs; without it media fields stay asset IDs. */
  media?: MediaViewDependencies;
  /** Delivery reads: the shape of rich-text values, populated targets included (`?richText=`; the default when absent). */
  richText?: RichTextMode;
  /** Delivery reads with `?seo=resolved`: the site's SEO defaults, merged into SEO fields. */
  seo?: SeoDefaults;
  /**
   * Schema lenses (plan schema-lenses): rows are projected in the shape of the client's schema version, with
   * today's visibility. Everything before projection (queries, policies, relation visibility, populate) stays
   * on `snapshot`, today's view.
   */
  lens?: ReadLens;
  /**
   * The instance's item ID key (plan item-ids), when the caller already holds it; read from `executor` (once per
   * handle) otherwise. Reads that run without a database (tests of the projection) pass one.
   */
  itemIdKey?: Buffer;
};

export type ReadLens = {
  /** The client's version of the request's workspace (names of models, kinds and components). */
  view: SchemaSnapshot;
  /** Today's definition read as the client's; null when the client's version does not know it. */
  lensFor: (definitionId: string) => DefinitionLens | null;
  /**
   * The client fields a lensed `fields=` named, by stable ID (gone ones read null); null: no selection. Applies
   * to the request's own rows only, never to populated targets.
   */
  selection: ReadonlySet<string> | null;
};

/** The plan's `homes` for a read in this environment (absent when nothing is read from elsewhere). */
export const homesOf = (env: Pick<ReadEnvironment, 'homes'>): { homes?: MemberReads } =>
  env.homes && env.homes.size > 0 ? { homes: env.homes } : {};

/**
 * Whether rows of this model show only the relation targets a delivery read would (null: every stored ID).
 * Admin reads see every ID of their own workspace's entries; a shared entry read from another workspace gets
 * delivery visibility there too, so the home's other IDs (its own posts, its drafts) never reach it (plan
 * shared-content, D2).
 */
const seesEveryTarget = (env: ReadEnvironment, model: ContentModel): boolean => !deliveryShaped(env, model);

/**
 * Whether rows of this model are shown in delivery's shape: on delivery reads, and on a shared entry an admin
 * reads from another workspace (plan shared-content, D2 and D7). Its relation IDs are those delivery shows,
 * and its media (fields and rich-text images) carry delivery's asset fields only, never the home's
 * attribution, folders, storage, or processing details.
 */
const deliveryShaped = (env: ReadEnvironment, model: ContentModel): boolean =>
  env.audience === 'delivery' || readsElsewhere(env.homes, model.definition.id);

/** Evaluated through the read's executor: a read inside a transaction never asks the pool for a second connection. */
export const readPolicy = (env: ReadEnvironment, modelId: string): Promise<Policy> =>
  env.permissions.evaluate(env.actor, { action: 'read', modelId }, env.executor);

/**
 * The plan members and shared conditions of a read over these members. A lone member's row filter stays a
 * plan condition, so a read of a model without kinds compiles exactly as it always has; with several, each
 * member carries its own.
 */
export const planMembers = (
  members: readonly ReadMember[],
  actor: Principal,
  homes?: MemberReads,
): { members: HeadQueryMember[]; conditions: RawBuilder<unknown>[] } => {
  const compiled = members.map((member) => ({
    modelId: member.model.definition.id,
    rowFilter: compileRowFilter(
      member.policy.rowFilter,
      rowPrincipalOf(actor, homes, member.model.definition.id),
    ),
  }));
  const [single] = compiled;
  if (compiled.length === 1 && single) {
    return { members: [{ modelId: single.modelId }], conditions: single.rowFilter ? [single.rowFilter] : [] };
  }
  return {
    members: compiled.map(({ modelId, rowFilter }) => ({
      modelId,
      ...(rowFilter ? { conditions: [rowFilter] } : {}),
    })),
    conditions: [],
  };
};

/**
 * Heads of the given entries that the policy lets the caller read, served per the locale chain (or per
 * `locales` when given: GraphQL's `fallback: false` and `localizations`).
 */
export const fetchHeadsByIds = async (
  env: ReadEnvironment,
  model: ContentModel,
  policy: Policy,
  ids: readonly string[],
  locales?: LocaleScope,
): Promise<HeadRow[]> => {
  if (ids.length === 0 || !policy.allowed) {
    return [];
  }
  const rowFilter = compileRowFilter(
    policy.rowFilter,
    rowPrincipalOf(env.actor, env.homes, model.definition.id),
  );
  const { rows } = compileHeadQuery({
    siteId: env.siteId,
    ...homesOf(env),
    members: [{ modelId: model.definition.id }],
    source: env.source,
    locales: locales ?? readScopeFor(env.snapshot, model.definition, env.locale, { fallback: true }),
    conditions: [entryIdIn(ids), ...(rowFilter ? [rowFilter] : [])],
    orderBy: [],
  });
  return contentQueriesRepository.runHeadQuery(rows, env.executor);
};

/** What a family fetch read: the readable members (with their policies) and their heads. */
export type FamilyHeads = { members: ReadMember[]; rows: HeadRow[] };

/**
 * Heads of the given entries over the model's family (a relation to a model accepts any of its kinds, plan
 * polymorphic-types), each member under its own read policy, served per the locale chain (or `locales`).
 * Members the caller may not read are left out.
 */
export const fetchFamilyHeadsByIds = async (
  env: ReadEnvironment,
  model: ContentModel,
  ids: readonly string[],
  locales?: LocaleScope,
): Promise<FamilyHeads> => {
  const members = await readableMembers(
    env.snapshot,
    familyIdsOf(env.snapshot, model.definition.id),
    (modelId) => readPolicy(env, modelId),
    model,
  );
  if (ids.length === 0 || members.length === 0) {
    return { members, rows: [] };
  }
  const plan = planMembers(members, env.actor, env.homes);
  const { rows } = compileHeadQuery({
    siteId: env.siteId,
    ...homesOf(env),
    members: plan.members,
    source: env.source,
    // Every member shares the root's localization (plan polymorphic-types, D3).
    locales: locales ?? readScopeFor(env.snapshot, model.definition, env.locale, { fallback: true }),
    conditions: [entryIdIn(ids), ...plan.conditions],
    orderBy: [],
  });
  return { members, rows: await contentQueriesRepository.runHeadQuery(rows, env.executor) };
};

/** How `fetchTargetHeadsByIds` serves locales: `fallback: false` serves the requested locale only (ADR 0004). */
export type TargetFetchOptions = { fallback?: boolean };

/**
 * The models among an interface's members (or any model, for any entry) that hold the given live entries on
 * the read's site, in the target's member order: one primary-key read of `entries` first, so an interface or
 * any-entry fetch plans arms only for the models that appear (plan interfaces, decision 8).
 */
const modelsHolding = async (
  env: ReadEnvironment,
  target: Exclude<RelationTarget, { kind: 'model' }>,
  ids: readonly string[],
): Promise<string[]> => {
  const entries = await entriesRepository.findByIds(ids, env.executor);
  const present = new Set(
    entries
      // Each model's entries live in its read's workspace: the request's, or a homed type's home.
      .filter(
        (entry) =>
          entry.deleted_at === null && entry.site_id === readSiteOf(env.homes, env.siteId, entry.model_id),
      )
      .map((entry) => entry.model_id),
  );
  const ordered = target.kind === 'interface' ? target.modelIds : [...present];
  return ordered.filter(
    (modelId) => present.has(modelId) && targetAcceptsModel(env.snapshot, target, modelId),
  );
};

/**
 * Heads of the given entries over everything a relation's target accepts (plan interfaces, D4): a model's
 * family, an interface's members, or any entry. Each member is read under its own read policy, in its own
 * locale scope (`readScopeFor` with `fallback`: a non-localized member serves its one head, a localized one
 * the chain, or the requested locale alone when `fallback` is false). Members the caller may not read, and
 * models holding none of the IDs, are left out.
 */
export const fetchTargetHeadsByIds = async (
  env: ReadEnvironment,
  target: RelationTarget,
  ids: readonly string[],
  options: TargetFetchOptions = {},
): Promise<FamilyHeads> => {
  const fallback = options.fallback ?? true;
  if (target.kind === 'model') {
    const model = resolveModelById(env.snapshot, target.id);
    if (!model) {
      return { members: [], rows: [] };
    }
    // Every kind shares the root's localization (plan polymorphic-types, D3): one scope serves the family.
    const locales = fallback
      ? undefined
      : readScopeFor(env.snapshot, model.definition, env.locale, { fallback });
    return fetchFamilyHeadsByIds(env, model, ids, locales);
  }
  if (ids.length === 0) {
    return { members: [], rows: [] };
  }
  const members = await readableMembers(env.snapshot, await modelsHolding(env, target, ids), (modelId) =>
    readPolicy(env, modelId),
  );
  if (members.length === 0) {
    return { members, rows: [] };
  }
  const { rows } = compileHeadQuery({
    siteId: env.siteId,
    ...homesOf(env),
    members: members.map(({ model, policy }) => {
      const rowFilter = compileRowFilter(
        policy.rowFilter,
        rowPrincipalOf(env.actor, env.homes, model.definition.id),
      );
      return {
        modelId: model.definition.id,
        conditions: rowFilter ? [rowFilter] : [],
        conditionsReadEntries: rowFilter !== null,
        locales: readScopeFor(env.snapshot, model.definition, env.locale, { fallback }),
      };
    }),
    source: env.source,
    locales: { kind: 'any' },
    conditions: [entryIdIn(ids)],
    conditionsReadEntries: false,
    orderBy: [],
  });
  return { members, rows: await contentQueriesRepository.runHeadQuery(rows, env.executor) };
};

/** Target heads read for relation visibility, by target model, for populate to reuse (same policy and locales). */
type FetchedTargets = Map<string, { ids: ReadonlySet<string>; heads: FamilyHeads }>;

/**
 * Relation targets the caller may see in these rows: for delivery, only targets that are published (at the
 * same snapshot) and readable under their model's policy, so a published entry never leaks the ID of a
 * draft (brief §10). A relation to a model with kinds shows targets of any kind the caller may read. Admin
 * reads see every ID (null). The heads read are returned for populate.
 */
const relationTargets = async (
  env: ReadEnvironment,
  model: ContentModel,
  rows: readonly HeadRow[],
  fields: readonly FieldDefinition[],
): Promise<{ visible: Set<string> | null; fetched: FetchedTargets }> => {
  const fetched: FetchedTargets = new Map();
  if (seesEveryTarget(env, model)) {
    return { visible: null, fetched };
  }
  const visible = new Set<string>();
  const targets = targetsByModel(
    model,
    rows.map((row) => row.data),
    fields,
  );
  // Keyed by the relation's stored target: a model, an interface or any entry (plan interfaces, D4).
  for (const [targetKey, ids] of targets) {
    const heads = await fetchTargetHeadsByIds(env, relationTargetFor(env.snapshot, targetKey), [...ids]);
    heads.rows.forEach((row) => visible.add(row.entry_id));
    fetched.set(targetKey, { ids, heads });
  }
  return { visible, fetched };
};

/**
 * The relation targets a delivery caller may see among these documents' relations, at any depth: published and
 * readable under their model's policy today. Null for admin reads (every ID shows). A write through a lens
 * compares a value sent back with the read without the others (plan schema-lenses).
 */
export const visibleRelationTargetIds = async (
  env: ReadEnvironment,
  model: ContentModel,
  documents: ReadonlyArray<Readonly<Record<string, unknown>>>,
): Promise<Set<string> | null> => {
  if (seesEveryTarget(env, model)) {
    return null;
  }
  const visible = new Set<string>();
  for (const [targetKey, ids] of targetsByModel(model, documents, model.definition.fields)) {
    const heads = await fetchTargetHeadsByIds(env, relationTargetFor(env.snapshot, targetKey), [...ids]);
    heads.rows.forEach((row) => visible.add(row.entry_id));
  }
  return visible;
};

/**
 * `fetchFamilyHeadsByIds` for populate, answered from the heads relation visibility already read when it
 * asked for every one of these IDs under the same policies and locale scope (populate's default), else from
 * the database.
 */
const fetchReusing =
  (fetched: FetchedTargets): PopulateEnvironment['fetch'] =>
  async (env, targetKey, ids) => {
    const known = fetched.get(targetKey);
    if (known && ids.every((id) => known.ids.has(id))) {
      const wanted = new Set(ids);
      return {
        members: known.heads.members,
        rows: known.heads.rows.filter((row) => wanted.has(row.entry_id)),
      };
    }
    return fetchTargetHeadsByIds(env, relationTargetFor(env.snapshot, targetKey), ids);
  };

/**
 * Whether projecting these rows reads anything more (relation targets, populated entries, asset views). When
 * not, a delivery read is complete in the one statement that fetched the rows (plan delivery-perf).
 */
export const needsFollowUpReads = (
  env: ReadEnvironment,
  model: ContentModel,
  rows: readonly HeadRow[],
  query: { fields: readonly FieldDefinition[] | null; populate: PopulateTree },
  policy: Policy,
): boolean => {
  if (query.populate.size > 0) {
    return true;
  }
  const fields = selectFields(model, policy.readMask, query.fields);
  const documents = rows.map((row) => row.data);
  return (
    (!seesEveryTarget(env, model) && targetsByModel(model, documents, fields).size > 0) ||
    needsMediaReads(env, model, rows, fields)
  );
};

/** Whether projecting these rows reads asset views (media fields, rich-text images, a default SEO image). */
export const needsMediaReads = (
  env: ReadEnvironment,
  model: ContentModel,
  rows: readonly HeadRow[],
  fields: readonly FieldDefinition[],
): boolean =>
  env.media !== undefined &&
  (mediaIdsOf(
    model,
    rows.map((row) => row.data),
    fields,
  ).size > 0 ||
    seoImageIdOf(env, fields) !== undefined);

/** The site's default social image a `?seo=resolved` read needs (when the response carries an SEO field). */
const seoImageIdOf = (env: ReadEnvironment, fields: readonly FieldDefinition[]): string | undefined =>
  env.seo?.imageId && seoFieldsOf(fields).length > 0 ? env.seo.imageId : undefined;

/** A default SEO image is shown only while it is a public image (never through a signed URL). */
export const isPublicImage = (view: Pick<MediaAssetView, 'visibility' | 'mimeType'>): boolean =>
  view.visibility === 'public' && view.mimeType.startsWith('image/');

type MediaViews = {
  /** Views by asset ID, in the audience's shape; null leaves IDs as stored. */
  byId: Map<string, { url: string }> | null;
  /** The default social image in the delivered shape, only when it is a live public image. */
  seoImage: unknown;
};

/**
 * Asset views for the media a response shows (media fields and rich-text images). Private assets get signed,
 * expiring URLs (package G); the read mask already decided whether the caller may see the field at all.
 * Delivery views carry only what a site needs, never storage keys or internal attribution.
 */
const loadMediaViews = async (
  env: ReadEnvironment,
  model: ContentModel,
  rows: readonly HeadRow[],
  fields: readonly FieldDefinition[],
): Promise<MediaViews> => {
  if (!env.media) {
    return { byId: null, seoImage: null };
  }
  const ids = mediaIdsOf(
    model,
    rows.map((row) => row.data),
    fields,
  );
  const seoImageId = seoImageIdOf(env, fields);
  if (ids.size === 0 && seoImageId === undefined) {
    return { byId: new Map(), seoImage: null };
  }
  const assets = await liveAssetsByWorkspace(env, model, ids, seoImageId);
  const views = await toAssetViews(env.media, assets, env.executor);
  const shaped = (view: MediaAssetView) => (deliveryShaped(env, model) ? toDeliveryAsset(view) : view);
  // Re-checked on every read: an image made private (or replaced by a non-image) after it was chosen never
  // appears, signed or not (rule 7).
  const seoImage = views.find((view) => view.id === seoImageId && isPublicImage(view));
  return {
    byId: new Map(views.map((view) => [view.id, shaped(view)])),
    seoImage: seoImage ? shaped(seoImage) : null,
  };
};

/**
 * The live assets among the rows' media and the default SEO image, each resolved on its own workspace (plan
 * shared-content, D7): the rows' assets on the workspace the rows are read from (a shared entry's home), the
 * SEO image on the reader's (its defaults are the reader's). One query per workspace present, at most two.
 */
const liveAssetsByWorkspace = async (
  env: ReadEnvironment,
  model: ContentModel,
  rowIds: ReadonlySet<string>,
  seoImageId: string | undefined,
) => {
  const bySite = new Map<string, Set<string>>();
  const add = (siteId: string, id: string) => bySite.set(siteId, (bySite.get(siteId) ?? new Set()).add(id));
  const rowSite = readSiteOf(env.homes, env.siteId, model.definition.id);
  rowIds.forEach((id) => add(rowSite, id));
  if (seoImageId !== undefined) {
    add(env.siteId, seoImageId);
  }
  const found = [];
  for (const [siteId, ids] of bySite) {
    found.push(...(await mediaAssetsRepository.findLiveManyOnSite(siteId, [...ids], env.executor)));
  }
  return found;
};

/** An asset as delivery shows it: what a site needs, never storage keys or internal attribution. */
export const toDeliveryAsset = (view: MediaAssetView) => ({
  id: view.id,
  filename: view.filename,
  mimeType: view.mimeType,
  sizeBytes: view.sizeBytes,
  width: view.width,
  height: view.height,
  alt: view.alt,
  caption: view.caption,
  focalPoint: view.focalPoint,
  url: view.url,
  urlExpiresAt: view.urlExpiresAt?.toISOString() ?? null,
  variants: view.variants
    .filter((variant) => variant.url !== null)
    .map(({ name, width, height, format, mimeType, url }) => ({
      name,
      width,
      height,
      format,
      mimeType,
      url,
    })),
});

export type ProjectedEntry = Record<string, unknown>;

/** The singular API IDs of a model's lineage, root first, the model last. */
export const kindLineage = (snapshot: ReadEnvironment['snapshot'], modelId: string): string[] =>
  [...snapshot.ancestors(modelId), modelId].flatMap((id) => {
    const apiKey = snapshot.byId.get(id)?.definition.apiKey;
    return apiKey === undefined ? [] : [apiKey];
  });

/**
 * System attributes first, then the readable, selected fields by API key. `__model` is the API ID of the
 * entry's own model, on every entry (plan polymorphic-types): a family read mixes kinds, and a client can rely
 * on it everywhere, as it does on `__component` in dynamic zones. `__kinds` is the kind's lineage, root first,
 * so a client can tell a Physical row from its Apparel kind without knowing the schema.
 */
export const systemAttributes = (env: ReadEnvironment, row: HeadRow): Record<string, unknown> => ({
  id: row.entry_id,
  // Through a lens, the names the client's version gave the model and its lineage.
  [MODEL_KEY]: (env.lens?.view ?? env.snapshot).byId.get(row.model_id)?.definition.apiKey ?? null,
  [KINDS_KEY]: kindLineage(env.lens?.view ?? env.snapshot, row.model_id),
  locale: row.locale,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
  ...(env.audience === 'delivery' ? { publishedAt: row.updated_at.toISOString() } : {}),
});

/**
 * The selected fields this row shows: all of them unless the policy's read masks differ by row, then those
 * the row's own mask allows (a field granted only on the caller's own entries stays off everyone else's).
 */
const fieldsOnRow = (
  env: ReadEnvironment,
  policy: Policy,
  fields: readonly FieldDefinition[],
  row: HeadRow,
): readonly FieldDefinition[] => {
  if (!policy.rowReadMasks) {
    return fields;
  }
  const mask = rowReadMask(policy, rowPrincipalOf(env.actor, env.homes, row.model_id), row);
  return fields.filter((field) => maskAllows(mask, field));
};

/**
 * Rows with an ID on every component instance (plan item-ids): the stored one, or the one derived for an item
 * stored without one, so every read shows the same `id` for the same stored item.
 */
const withRowItemIds = async (
  env: ReadEnvironment,
  model: ContentModel,
  rows: readonly HeadRow[],
  selected: (fieldId: string) => boolean,
): Promise<HeadRow[]> => {
  // Only the component fields the read shows: a field it does not select never costs a derivation.
  const fields = model.definition.fields.filter(
    (field) => (field.type === 'component' || field.type === 'dynamiczone') && selected(field.id),
  );
  if (fields.length === 0 || rows.length === 0) {
    return [...rows];
  }
  const key = env.itemIdKey ?? (await itemIdKeyOf(env.executor));
  // Cached per stored value, schema and scope (content/itemIdCache.ts): the same IDs `withItemIds` derives.
  return rows.map((row) => ({
    ...row,
    data: withItemIdsCached(
      row.data,
      fields,
      model.components,
      itemIdScopeOf(key, row.entry_id, model, row.locale),
    ),
  }));
};

/** The fields a read selects, by ID (`fields=`, or a lensed selection); every field without one. */
const selectionOf = (
  env: ReadEnvironment,
  query: { fields: readonly FieldDefinition[] | null },
): ((fieldId: string) => boolean) => {
  const selection = env.lens
    ? (env.lens.selection ?? (query.fields ? new Set(query.fields.map((field) => field.id)) : null))
    : query.fields
      ? new Set(query.fields.map((field) => field.id))
      : null;
  return (fieldId) => selection === null || selection.has(fieldId);
};

export const projectRows = async (
  env: ReadEnvironment,
  model: ContentModel,
  policy: Policy,
  storedRows: readonly HeadRow[],
  query: { fields: readonly FieldDefinition[] | null; populate: PopulateTree },
): Promise<Array<{ row: HeadRow; data: ProjectedEntry }>> => {
  const rows = await withRowItemIds(env, model, storedRows, selectionOf(env, query));
  // Callers key results by the row objects they passed in: each result names its stored row.
  const original = new Map(rows.map((row, index) => [row, storedRows[index] as HeadRow]));
  const projected = env.lens
    ? await projectRowsThroughLens(env, env.lens, model, policy, rows, query)
    : await projectStoredRows(env, model, policy, rows, query);
  return projected.map((result) => ({ ...result, row: original.get(result.row) ?? result.row }));
};

const projectStoredRows = async (
  env: ReadEnvironment,
  model: ContentModel,
  policy: Policy,
  rows: readonly HeadRow[],
  query: { fields: readonly FieldDefinition[] | null; populate: PopulateTree },
): Promise<Array<{ row: HeadRow; data: ProjectedEntry }>> => {
  const fields = selectFields(model, policy.readMask, query.fields);
  const { visible: visibleTargets, fetched } = await relationTargets(env, model, rows, fields);
  const populateEnv: PopulateEnvironment = {
    ...env,
    project: projectRows,
    fetch: fetchReusing(fetched),
    system: systemAttributes,
  };
  const populated = await populateRelations(populateEnv, rows, fields, query.populate);
  const media = await loadMediaViews(env, model, rows, fields);
  return rows.map((row) => {
    const rowFields = fieldsOnRow(env, policy, fields, row);
    const data = projectData(row.data, {
      model,
      fields: rowFields,
      visibleTargets,
      populated,
      ...(env.audience === 'delivery'
        ? { richText: env.richText ?? DEFAULT_RICH_TEXT_MODE }
        : { keepUnresolvedMedia: !deliveryShaped(env, model) }),
      mediaAssets: media.byId,
      publicComponentFieldsOnly: hidesPrivateComponentFields(policy.readMask),
    });
    return {
      row,
      data: env.seo
        ? resolveSeoFields(
            env,
            { defaults: env.seo, image: media.seoImage },
            model,
            policy,
            rowFields,
            row,
            data,
          )
        : data,
    };
  });
};

/** Visible today by the mask, by stable ID: exactly what the caller sees without a version, deprecation included. */
const visibleToday = (mask: FieldMask, field: FieldDefinition): boolean => maskAllows(mask, field);

/** A relation the client's version pointed elsewhere: today's IDs are not its target's entries. */
const targetMoved = (lens: DefinitionLens, fieldId: string): boolean => {
  const field = lens.fields.find((candidate) => candidate.fieldId === fieldId);
  return (
    field !== undefined &&
    field.kind !== 'null' &&
    field.client.type === 'relation' &&
    field.stored.type === 'relation' &&
    field.client.settings.target !== field.stored.settings.target
  );
};

/** Today's component fields by ID, for today's visibility of the client's component fields. */
const componentFieldsOf = (model: ContentModel): Map<string, FieldDefinition> =>
  new Map(
    [...model.components.values()].flatMap(({ definition }) =>
      definition.fields.map((field) => [field.id, field] as const),
    ),
  );

/**
 * Whether a client field reads null through a lens (never a value): public in the client's version, gone or
 * not readable today, and the caller's grant on the model unrestricted. `fields=` may name it; filters and
 * sorts on it are refused as they are today.
 */
export const readsNullThroughLens = (
  clientField: FieldDefinition,
  today: FieldDefinition | undefined,
  mask: FieldMask,
  policy: Policy,
): boolean =>
  clientField.public &&
  !clientField.deprecated &&
  (today === undefined || !visibleToday(mask, today)) &&
  // The grant's shape decides, never what the mask happens to cover today (permissions/unrestrictedGrant.ts).
  hasUnrestrictedGrant(policy, 'read');
/**
 * What a lensed query may name on a model for this caller (plan schema-lenses): `readsNull`, the client fields
 * it reads as null (`fields=` may name them); `mayName`, the client fields whose fate since the version it may
 * learn (a grant naming no fields, the field public at the version). Anything else is answered as a field that
 * never existed.
 */
export const lensQueryVisibility = (
  clientModel: ContentModel | undefined,
  model: ContentModel,
  policy: Policy,
): { readsNull: (fieldId: string) => boolean; mayName: (fieldId: string) => boolean } => {
  const today = new Map(model.definition.fields.map((field) => [field.id, field]));
  const mask = everyRowReadMask(policy);
  const unrestricted = hasUnrestrictedGrant(policy, 'read');
  const clientField = (fieldId: string) =>
    clientModel?.definition.fields.find((candidate) => candidate.id === fieldId);
  return {
    readsNull: (fieldId) => {
      const field = clientField(fieldId);
      return field !== undefined && readsNullThroughLens(field, today.get(fieldId), mask, policy);
    },
    mayName: (fieldId) => {
      const field = clientField(fieldId);
      return unrestricted && field !== undefined && field.public && !field.deprecated;
    },
  };
};

/**
 * `projectRows` through a schema lens (plan schema-lenses): today's rows, read with today's policies, relation
 * visibility, populate and asset views, then translated (`readThroughLens`), cut to what the caller may read
 * today (by stable ID, at every depth; never by the client's flags), and projected through the client's
 * definition. A client field public in its version that the caller cannot read today (gone, or private since)
 * shows as null for a caller with an unrestricted grant, and not at all otherwise. Rows of a model the client's
 * version does not know are left out, and so are relation targets of such models.
 */
const projectRowsThroughLens = async (
  env: ReadEnvironment,
  readLens: ReadLens,
  model: ContentModel,
  policy: Policy,
  rows: readonly HeadRow[],
  query: { fields: readonly FieldDefinition[] | null; populate: PopulateTree },
): Promise<Array<{ row: HeadRow; data: ProjectedEntry }>> => {
  const lens = readLens.lensFor(model.definition.id);
  const clientModel = resolveModelById(readLens.view, model.definition.id);
  if (!lens || !clientModel || lens.status === 'gone') {
    return [];
  }
  const selection =
    readLens.selection ?? (query.fields ? new Set(query.fields.map((field) => field.id)) : null);
  const isSelected = (fieldId: string) => selection === null || selection.has(fieldId);
  const today = new Map(model.definition.fields.map((field) => [field.id, field]));
  // Today's fields behind the client's, for relation visibility, populate and asset views.
  const fields = lens.fields.flatMap((field) => {
    const current = today.get(field.fieldId);
    return current &&
      field.kind !== 'null' &&
      isSelected(field.fieldId) &&
      visibleToday(policy.readMask, current) &&
      !targetMoved(lens, field.fieldId)
      ? [current]
      : [];
  });
  const { visible, fetched } = await relationTargets(env, model, rows, fields);
  // A target of a model (a kind) the client's version does not know is not an entry it can read.
  const unknownTargets = new Set(
    [...fetched.values()].flatMap(({ heads }) =>
      heads.rows.filter((row) => !readLens.view.byId.has(row.model_id)).map((row) => row.entry_id),
    ),
  );
  const visibleTargets = visible && new Set([...visible].filter((id) => !unknownTargets.has(id)));
  const populateEnv: PopulateEnvironment = {
    ...env,
    // A `fields=` selection is the request's own rows', never a populated target's.
    lens: { ...readLens, selection: null },
    project: projectRows,
    fetch: fetchReusing(fetched),
    system: systemAttributes,
  };
  const populated = await populateRelations(populateEnv, rows, fields, query.populate);
  const media = await loadMediaViews(env, model, rows, fields);
  const publicOnly = hidesPrivateComponentFields(policy.readMask);
  const componentsToday = componentFieldsOf(model);
  const componentFieldReadable = (fieldId: string) => {
    const current = componentsToday.get(fieldId);
    return current !== undefined && !current.deprecated && (current.public || !publicOnly);
  };
  return rows.map((row) => {
    const mask = policy.rowReadMasks
      ? rowReadMask(policy, rowPrincipalOf(env.actor, env.homes, row.model_id), row)
      : policy.readMask;
    const unrestricted = hasUnrestrictedGrant(policy, 'read');
    const readable = (fieldId: string) => {
      const current = today.get(fieldId);
      return current !== undefined && visibleToday(mask, current);
    };
    const clientFields = clientModel.definition.fields.filter(
      (field) =>
        isSelected(field.id) &&
        (readable(field.id) || readsNullThroughLens(field, today.get(field.id), mask, policy)),
    );
    // Only what the caller may read today keeps a value, at every depth.
    const read = readableThroughLens(lens, readThroughLens(lens, row.data), readable, componentFieldReadable);
    for (const field of clientFields) {
      if (targetMoved(lens, field.id)) {
        delete read[field.id];
      }
    }
    const data = projectData(read, {
      model: clientModel,
      fields: clientFields,
      visibleTargets,
      populated,
      ...(env.audience === 'delivery'
        ? { richText: env.richText ?? DEFAULT_RICH_TEXT_MODE }
        : { keepUnresolvedMedia: !deliveryShaped(env, model) }),
      mediaAssets: media.byId,
      publicComponentFieldsOnly: publicOnly,
      // Readable today, or (unrestricted) public in the client's version: then it holds no value, reads null.
      componentFieldVisible: (field) =>
        componentFieldShownThroughLens(field, componentFieldReadable(field.id), unrestricted),
    });
    return {
      row,
      data: env.seo
        ? resolveSeoFields(
            env,
            { defaults: env.seo, image: media.seoImage },
            clientModel,
            policy,
            clientFields,
            // Resolved from what the lens reads and the caller may see, never the raw stored row (a title field
            // removed since keeps its stored value there).
            { ...row, data: read },
            data,
          )
        : data,
    };
  });
};

/** What a projection takes from a query: the selected fields and what to populate. */
export type ProjectionQuery = { fields: readonly FieldDefinition[] | null; populate: PopulateTree };

/**
 * Rows of a family read projected each through its own member (plan polymorphic-types): the member's
 * effective fields, read mask, components and SEO fields. Without `fields=` a row carries every field its kind
 * has and the caller may read; with it, the named (shared) fields. Rows keep their order; a row of a model
 * that is not a member is left out. An interface read (plan interfaces) passes each member's own query
 * (`memberQuery`): its `fields` and `populate` name the member's field IDs.
 */
export const projectMemberRows = async (
  env: ReadEnvironment,
  members: readonly ReadMember[],
  rows: readonly HeadRow[],
  query: ProjectionQuery | ((member: ReadMember) => ProjectionQuery),
): Promise<Array<{ row: HeadRow; data: ProjectedEntry }>> => {
  const projected = new Map<HeadRow, ProjectedEntry>();
  for (const group of groupByMember(members, rows)) {
    for (const { row, data } of await projectRows(
      env,
      group.member.model,
      group.member.policy,
      group.rows,
      typeof query === 'function' ? query(group.member) : query,
    )) {
      projected.set(row, data);
    }
  }
  return rows.flatMap((row) => {
    const data = projected.get(row);
    return data ? [{ row, data }] : [];
  });
};
