import { PassThrough, type Readable } from 'node:stream';
import { DEFINITION_KINDS } from '@shapio/schema';
import {
  PROMOTION_ERRORS,
  PROMOTION_MAX_BUNDLE_BYTES,
  PROMOTION_MAX_DEFINITIONS,
  PROMOTION_MAX_ENTRY_ITEMS,
  PROMOTION_MAX_LINE_BYTES,
  PROMOTION_MAX_MEDIA_FILES,
} from '../../constants/promotion.js';
import { schemaVersionToken } from '../../constants/schemaLens.js';
import { SHAPIO_VERSION } from '../../constants/version.js';
import type { ContentData } from '../../db/contentData.js';
import type { Database } from '../../db/index.js';
import { AppError } from '../../helpers/appError.js';
import { digestStream } from '../../media/checksum.js';
import type { MediaStorage, StorageDriver } from '../../media/types.js';
import * as changeSetItemsRepository from '../../repositories/changeSetItems.js';
import type { ChangeSetItemRow } from '../../repositories/changeSetItems.js';
import type { ChangeSetRow } from '../../repositories/changeSets.js';
import * as mediaAssetsRepository from '../../repositories/mediaAssets.js';
import type { MediaAssetRow } from '../../repositories/mediaAssets.js';
import * as publicationsRepository from '../../repositories/publications.js';
import * as schemaActivationsRepository from '../../repositories/schemaActivations.js';
import * as schemaDraftsRepository from '../../repositories/schemaDrafts.js';
import type { SchemaDraftRow } from '../../repositories/schemaDrafts.js';
import * as schemaModelsRepository from '../../repositories/schemaModels.js';
import * as snapshotDiffRepository from '../../repositories/snapshotDiff.js';
import * as transferExportRepository from '../../repositories/transferExport.js';
import { loadRequestLens, type UnavailableDefinition } from '../../schema/lens/views.js';
import type { SchemaSnapshot } from '../../schema/snapshot.js';
import { readStoredRevision } from '../../schema/storedDefinition.js';
import { resolveModelById, type ContentModel } from '../model.js';
import { writeText } from '../transfer/ndjson.js';
import { mediaIdsOf } from '../write/references.js';
import { dependencyClosure, dependencyRecords } from './bundleDependencies.js';
import {
  PROMOTION_FORMAT,
  PROMOTION_FORMAT_VERSION,
  readPromotedFrom,
  toPromotionLine,
  type PromotionDefinitionRecord,
  type PromotionEntryLocale,
  type PromotionEntryRecord,
  type PromotionHeaderRecord,
  type PromotionMediaAssetRecord,
  type PromotionMediaFolderRecord,
  type PromotionRecord,
} from './format.js';
import { promotionStateHash } from './hash.js';

/**
 * The promotion bundle of one shipped change set (plan promotion §6), built from immutable history so the same
 * set always gives the same bundle: for each (entry, locale) item, the revision live at the set's snapshot N
 * and the content published right before the ship (snapshot N - 1), each hashed with the model it was stored
 * under; schema items as the definition active at the draft's base against the one the ship activated; and
 * the definitions the publishing entries need that the set did not change, as dependencies.
 *
 * Two steps. `planPromotionBundle` reads everything but the content it sends (hashes, revision IDs, media,
 * definitions) and refuses a set it cannot export before any byte goes out. `createPromotionBundleStream`
 * then streams the records, reading the content in batches.
 */

/** Entries whose revisions one query reads (hashing and streaming alike). */
const BATCH_SIZE = 200;

export type PromotionBundleSource = {
  db: Database;
  site: { id: string; key: string };
  /** The workspace's current schema view (the base the versions of the set's ship are read against). */
  current: SchemaSnapshot;
  storage: MediaStorage;
  /** This instance's public URL with its base path, as the header names it. */
  publicUrl: string;
  schemaId: string;
};

/** One locale of a planned entry: what the stream sends, without the content (read again when streaming). */
type PlannedLocale = Omit<PromotionEntryLocale, 'data'>;
type PlannedEntry = Omit<PromotionEntryRecord, 'locales'> & { locales: PlannedLocale[] };

export type PromotionBundlePlan = {
  header: PromotionHeaderRecord;
  locales: string[];
  definitions: PromotionDefinitionRecord[];
  folders: PromotionMediaFolderRecord[];
  assets: PromotionMediaAssetRecord[];
  entries: PlannedEntry[];
  counts: Record<string, number>;
};

export const notExportable = (reason: string, details: Record<string, unknown> = {}) =>
  new AppError(409, PROMOTION_ERRORS.notExportable, `This change set cannot be exported: ${reason}`, {
    reason,
    ...details,
  });

const tooLarge = (what: string, count: number, limit: number) =>
  new AppError(
    413,
    PROMOTION_ERRORS.tooLarge,
    `This change set has ${count} ${what}; at most ${limit} can be pulled at once`,
    { what, count, limit },
  );

/** A set's snapshot number, or refused: only shipped sets with a snapshot can be exported. */
export const exportableSeqOf = (row: ChangeSetRow): number => {
  if (row.status !== 'shipped') {
    throw notExportable(`it is ${row.status}; only shipped change sets can be pulled`, {
      status: row.status,
    });
  }
  if (row.shipped_seq === null) {
    throw notExportable('it shipped before change sets recorded their snapshot');
  }
  return Number(row.shipped_seq);
};

// ---- Schema versions and views ----

type ShipVersions = { before: number; after: number };

/**
 * The global schema versions active right before the ship and right after it. A ship with schema items
 * activated exactly one version (`schema_version_after`, bumped once); one without took its snapshot under the
 * version then active, which the ledger recorded.
 */
const shipVersionsOf = async (
  source: PromotionBundleSource,
  row: ChangeSetRow,
  seq: number,
  hasSchema: boolean,
): Promise<ShipVersions> => {
  if (hasSchema) {
    if (row.schema_version_after === null) {
      throw notExportable('it does not record the schema version it activated');
    }
    return { before: row.schema_version_after - 1, after: row.schema_version_after };
  }
  const version = (await snapshotDiffRepository.schemaVersionsAt(source.site.id, [seq], source.db)).get(seq);
  if (version === null || version === undefined) {
    throw notExportable('its snapshot has no recorded schema version (it is older than the snapshot ledger)');
  }
  return { before: version, after: version };
};

type VersionView = { view: SchemaSnapshot; unavailable: ReadonlyMap<string, UnavailableDefinition> };

const viewAt = async (source: PromotionBundleSource, version: number): Promise<VersionView> => {
  const lens = await loadRequestLens(source.db, source.current, version, null);
  return lens
    ? { view: lens.view, unavailable: lens.unavailable ?? new Map() }
    : { view: source.current, unavailable: new Map() };
};

/** Refuses when the history of a definition the bundle reads does not reach the version (pre-0.9.0 data). */
const assertHistoryReaches = (at: VersionView, version: number, ids: Iterable<string>) => {
  for (const id of ids) {
    const missing = at.unavailable.get(id);
    if (missing) {
      throw notExportable(
        `the schema history of "${missing.apiKey}" before version ${missing.oldestVersion} is missing (it predates Shapio 0.9.0), so its content at version ${version} cannot be read`,
        { apiKey: missing.apiKey, oldestVersion: missing.oldestVersion, version },
      );
    }
  }
};

const modelAt = (at: VersionView, modelId: string, version: number): ContentModel => {
  const model = resolveModelById(at.view, modelId);
  if (!model) {
    throw notExportable(`model ${modelId} is not in the schema at version ${version}`, { modelId, version });
  }
  return model;
};

// ---- Entries ----

type EntryPlanning = {
  entries: PlannedEntry[];
  locales: Set<string>;
  mediaIds: Set<string>;
  /** The schema right after the ship (what the entries' dependencies are read from); absent without entries. */
  after?: VersionView;
};

const keyOf = (entryId: string, locale: string) => `${entryId}:${locale}`;

const servedAt = async (source: PromotionBundleSource, entryIds: string[], seq: number) =>
  new Map(
    (await publicationsRepository.findRevisionsLiveAt(source.site.id, entryIds, seq, source.db)).map(
      (row) => [keyOf(row.entry_id, row.locale), row],
    ),
  );

/**
 * One planned locale, or null when the ship left its published content as it was (same content without item
 * IDs before and after: nothing to pull).
 */
const planLocale = (
  item: ChangeSetItemRow,
  before: Readonly<ContentData> | null,
  after: { revision_id: string; data: ContentData } | undefined,
  models: { before: () => ContentModel; after: () => ContentModel },
  planning: EntryPlanning,
): PlannedLocale | null => {
  const expectedHash = before === null ? null : promotionStateHash(before, models.before());
  const afterModel = after ? models.after() : null;
  const afterHash = after && afterModel ? promotionStateHash(after.data, afterModel) : null;
  if (expectedHash === afterHash) {
    return null;
  }
  if (after && afterModel) {
    for (const id of mediaIdsOf(afterModel, [after.data])) {
      planning.mediaIds.add(id);
    }
  }
  return {
    locale: item.locale ?? '',
    action: after ? 'publish' : 'unpublish',
    expectedHash,
    // The creation time is read with the content when streaming.
    source: { revisionId: after?.revision_id ?? null, createdAt: null },
  };
};

const planEntryBatch = async (
  source: PromotionBundleSource,
  items: readonly ChangeSetItemRow[],
  seq: number,
  views: { before: VersionView; after: VersionView; versions: ShipVersions },
  planning: EntryPlanning,
) => {
  const entryIds = [...new Set(items.map((item) => item.entry_id ?? ''))];
  const [beforeShip, shipped] = await Promise.all([
    servedAt(source, entryIds, seq - 1),
    servedAt(source, entryIds, seq),
  ]);
  const byEntry = new Map<string, PlannedEntry>();
  for (const item of items) {
    const entryId = item.entry_id ?? '';
    const modelId = item.model_id ?? '';
    const key = keyOf(entryId, item.locale ?? '');
    const models = {
      before: () => modelAt(views.before, modelId, views.versions.before),
      after: () => modelAt(views.after, modelId, views.versions.after),
    };
    const planned = planLocale(item, beforeShip.get(key)?.data ?? null, shipped.get(key), models, planning);
    if (!planned) {
      continue;
    }
    const model = resolveModelById(views.after.view, modelId) ?? resolveModelById(views.before.view, modelId);
    if (model?.definition.localized) {
      planning.locales.add(planned.locale);
    }
    const entry = byEntry.get(entryId) ?? {
      type: 'entry' as const,
      id: entryId,
      modelId,
      singleton: model?.definition.kind === 'singleton',
      locales: [],
    };
    entry.locales.push(planned);
    byEntry.set(entryId, entry);
  }
  planning.entries.push(...byEntry.values());
};

const planEntries = async (
  source: PromotionBundleSource,
  entryItems: readonly ChangeSetItemRow[],
  seq: number,
  versions: ShipVersions,
): Promise<EntryPlanning> => {
  const planning: EntryPlanning = { entries: [], locales: new Set(), mediaIds: new Set() };
  if (entryItems.length === 0) {
    return planning;
  }
  const before = await viewAt(source, versions.before);
  const after = versions.after === versions.before ? before : await viewAt(source, versions.after);
  const modelIds = new Set(entryItems.map((item) => item.model_id ?? ''));
  assertHistoryReaches(before, versions.before, modelIds);
  assertHistoryReaches(after, versions.after, modelIds);
  planning.after = after;
  // Items of one entry stay in one batch, so each entry is one record.
  const byEntry = [...Map.groupBy(entryItems, (item) => item.entry_id ?? '').values()];
  for (let start = 0; start < byEntry.length; start += BATCH_SIZE) {
    await planEntryBatch(
      source,
      byEntry.slice(start, start + BATCH_SIZE).flat(),
      seq,
      {
        before,
        after,
        versions,
      },
      planning,
    );
  }
  return planning;
};

// ---- Definitions ----

const isDefinitionKind = (kind: string): kind is PromotionDefinitionRecord['kind'] =>
  (DEFINITION_KINDS as readonly string[]).includes(kind);

const beforeHashOf = async (source: PromotionBundleSource, draft: SchemaDraftRow) => {
  if (draft.base_version === null) {
    return null;
  }
  const revision = await schemaModelsRepository.findRevisionByVersion(
    draft.definition_id,
    draft.base_version,
    source.db,
  );
  if (!revision) {
    throw notExportable(`version ${draft.base_version} of "${draft.api_key}" is missing`, {
      apiKey: draft.api_key,
    });
  }
  return (await readStoredRevision(revision.definition, revision.hash)).hash;
};

/** Each schema item: the hash of the definition at its base and the definition the ship activated (null: deleted). */
const planDefinitions = async (
  source: PromotionBundleSource,
  drafts: readonly SchemaDraftRow[],
  versionAfter: number,
): Promise<PromotionDefinitionRecord[]> => {
  if (drafts.length === 0) {
    return [];
  }
  const activated = new Map(
    (await schemaActivationsRepository.findAt(versionAfter, source.db, { siteId: source.site.id })).map(
      (row) => [row.modelId, row],
    ),
  );
  const records: PromotionDefinitionRecord[] = [];
  for (const draft of drafts) {
    const row = activated.get(draft.definition_id);
    if (!row || !isDefinitionKind(draft.kind)) {
      throw notExportable(`the schema history of "${draft.api_key}" does not reach version ${versionAfter}`, {
        apiKey: draft.api_key,
        version: versionAfter,
      });
    }
    records.push({
      type: 'definition',
      id: draft.definition_id,
      kind: draft.kind,
      // Where the activation placed it (a deletion's row keeps the scope the definition had).
      scope: row.siteId === null ? 'network' : 'site',
      beforeHash: await beforeHashOf(source, draft),
      definition:
        row.revisionId === null
          ? null
          : (await readStoredRevision(row.definition, row.hash ?? '')).definition,
    });
  }
  return records;
};

/**
 * The definitions the entries that publish need but the set did not change (`bundleDependencies.ts`), as
 * they were right after the ship.
 */
const planDependencies = (
  planning: EntryPlanning,
  versionAfter: number,
  changed: readonly PromotionDefinitionRecord[],
): PromotionDefinitionRecord[] => {
  const modelIds = new Set(
    planning.entries
      .filter((entry) => entry.locales.some((locale) => locale.action === 'publish'))
      .map((entry) => entry.modelId),
  );
  if (!planning.after || modelIds.size === 0) {
    return [];
  }
  const needed = dependencyClosure(planning.after.view, modelIds).map((active) => active.definition.id);
  assertHistoryReaches(planning.after, versionAfter, needed);
  return dependencyRecords(planning.after.view, modelIds, new Set(changed.map((record) => record.id)));
};

// ---- Media ----

/** The stored checksum, or the file's (an asset whose checksum job has not run yet). */
const sha256Of = async (source: PromotionBundleSource, asset: MediaAssetRow): Promise<string> => {
  if (asset.checksum_sha256 !== null) {
    return asset.checksum_sha256;
  }
  const adapter = source.storage.get(asset.storage_driver as StorageDriver);
  return (await digestStream(await adapter.getStream(asset.storage_key))).sha256;
};

const toAssetRecord = async (
  source: PromotionBundleSource,
  asset: MediaAssetRow,
): Promise<PromotionMediaAssetRecord> => ({
  type: 'mediaAsset',
  id: asset.id,
  folderId: asset.folder_id,
  filename: asset.original_filename,
  mimeType: asset.mime_type,
  sizeBytes: Number(asset.size_bytes),
  width: asset.width,
  height: asset.height,
  sha256: await sha256Of(source, asset),
  alt: asset.alt,
  caption: asset.caption,
  focalX: asset.focal_x,
  focalY: asset.focal_y,
  visibility: asset.visibility as 'public' | 'private',
  storageKey: asset.storage_key,
});

/** The folders the assets sit in and every ancestor of them, parents before children. */
export const foldersFor = (
  all: readonly { id: string; parent_id: string | null; name: string }[],
  folderIds: Iterable<string>,
): PromotionMediaFolderRecord[] => {
  const byId = new Map(all.map((folder) => [folder.id, folder]));
  const ordered: PromotionMediaFolderRecord[] = [];
  const done = new Set<string>();
  for (const folderId of folderIds) {
    const chain: string[] = [];
    for (let id: string | null = folderId; id !== null && !done.has(id) && !chain.includes(id);) {
      chain.push(id);
      id = byId.get(id)?.parent_id ?? null;
    }
    for (const id of chain.reverse()) {
      const folder = byId.get(id);
      done.add(id);
      if (folder) {
        ordered.push({ type: 'mediaFolder', id, parentId: folder.parent_id, name: folder.name });
      }
    }
  }
  return ordered;
};

/**
 * The workspace's live assets the pulled content points at. An asset deleted since the set shipped is left
 * out: the pulling instance reports the reference like any missing asset.
 */
const planMedia = async (source: PromotionBundleSource, mediaIds: ReadonlySet<string>) => {
  if (mediaIds.size > PROMOTION_MAX_MEDIA_FILES) {
    throw tooLarge('media files', mediaIds.size, PROMOTION_MAX_MEDIA_FILES);
  }
  const assets = (
    await mediaAssetsRepository.findLiveManyOnSite(source.site.id, [...mediaIds], source.db)
  ).sort((a, b) => a.id.localeCompare(b.id));
  const records: PromotionMediaAssetRecord[] = [];
  for (const asset of assets) {
    records.push(await toAssetRecord(source, asset));
  }
  const folderIds = new Set(assets.flatMap((asset) => (asset.folder_id === null ? [] : [asset.folder_id])));
  const folders =
    folderIds.size === 0
      ? []
      : foldersFor(await transferExportRepository.listMediaFolders(source.site.id, source.db), folderIds);
  return { assets: records, folders };
};

// ---- Plan ----

const countsOf = (plan: Omit<PromotionBundlePlan, 'counts' | 'header'>): Record<string, number> => ({
  locale: plan.locales.length,
  definition: plan.definitions.length,
  mediaFolder: plan.folders.length,
  mediaAsset: plan.assets.length,
  entry: plan.entries.length,
  entryLocale: plan.entries.reduce((sum, entry) => sum + entry.locales.length, 0),
});

/**
 * Everything the bundle of a shipped set holds except the content itself. Refuses a set that is not shipped,
 * shipped before snapshots were recorded, or whose schema history from before 0.9.0 is missing
 * (`PROMOTION_NOT_EXPORTABLE`), and one over the pull caps (`PROMOTION_TOO_LARGE`).
 */
export const planPromotionBundle = async (
  source: PromotionBundleSource,
  row: ChangeSetRow,
): Promise<PromotionBundlePlan> => {
  const seq = exportableSeqOf(row);
  const items = await changeSetItemsRepository.listForSet(row.id, source.db);
  const entryItems = items.filter((item) => item.kind === 'entry' && item.entry_id !== null);
  if (entryItems.length > PROMOTION_MAX_ENTRY_ITEMS) {
    throw tooLarge('entry items', entryItems.length, PROMOTION_MAX_ENTRY_ITEMS);
  }
  const drafts = await schemaDraftsRepository.listForSet(row.id, source.db);
  if (drafts.length > PROMOTION_MAX_DEFINITIONS) {
    throw tooLarge('schema items', drafts.length, PROMOTION_MAX_DEFINITIONS);
  }
  const versions = await shipVersionsOf(source, row, seq, drafts.length > 0);
  const changed = await planDefinitions(source, drafts, versions.after);
  const planning = await planEntries(source, entryItems, seq, versions);
  const definitions = [...changed, ...planDependencies(planning, versions.after, changed)];
  if (definitions.length > PROMOTION_MAX_DEFINITIONS) {
    throw tooLarge(
      'definitions (with the ones its entries need)',
      definitions.length,
      PROMOTION_MAX_DEFINITIONS,
    );
  }
  const media = await planMedia(source, planning.mediaIds);
  const body = {
    locales: [...planning.locales].sort(),
    definitions,
    folders: media.folders,
    assets: media.assets,
    entries: planning.entries,
  };
  const counts = countsOf(body);
  return {
    ...body,
    counts,
    header: {
      type: 'header',
      format: PROMOTION_FORMAT,
      formatVersion: PROMOTION_FORMAT_VERSION,
      shapioVersion: SHAPIO_VERSION,
      upstream: {
        url: source.publicUrl,
        siteKey: source.site.key,
        schemaVersion: schemaVersionToken(source.schemaId, versions.after),
      },
      changeSet: {
        id: row.id,
        title: row.title,
        description: row.description,
        shippedSeq: seq,
        shippedAt: (row.shipped_at ?? row.updated_at).toISOString(),
        promotedFrom: row.promoted_from === null ? null : readPromotedFrom(row.promoted_from),
      },
      counts,
    },
  };
};

// ---- Stream ----

/** The entry records of a plan with their content, read in batches by revision ID. */
async function* entryRecords(
  db: Database,
  entries: readonly PlannedEntry[],
): AsyncGenerator<PromotionEntryRecord> {
  for (let start = 0; start < entries.length; start += BATCH_SIZE) {
    const batch = entries.slice(start, start + BATCH_SIZE);
    const ids = batch.flatMap((entry) =>
      entry.locales.flatMap((locale) =>
        locale.source.revisionId === null ? [] : [locale.source.revisionId],
      ),
    );
    const revisions = new Map(
      (await transferExportRepository.listRevisionsByIds(ids, db)).map((revision) => [revision.id, revision]),
    );
    for (const entry of batch) {
      yield {
        ...entry,
        locales: entry.locales.map((locale) => {
          const revision =
            locale.source.revisionId === null ? undefined : revisions.get(locale.source.revisionId);
          return {
            ...locale,
            data: revision?.data ?? null,
            source: { revisionId: locale.source.revisionId, createdAt: revision?.created_at ?? null },
          };
        }),
      };
    }
  }
}

/** Every record of a planned bundle, in the order the format requires. */
export async function* promotionBundleRecords(
  db: Database,
  plan: PromotionBundlePlan,
): AsyncGenerator<PromotionRecord> {
  yield plan.header;
  for (const code of plan.locales) {
    yield { type: 'locale', code };
  }
  yield* plan.definitions;
  yield* plan.folders;
  yield* plan.assets;
  yield* entryRecords(db, plan.entries);
  yield { type: 'end', counts: plan.counts };
}

/** A bundle over the line or total cap the pulling instance accepts: stopped, so it lacks its `end`. */
const overCap = (what: string, limit: number) =>
  new AppError(413, PROMOTION_ERRORS.tooLarge, `The bundle has ${what} over ${limit} bytes`, { limit });

/**
 * Streams a planned bundle as NDJSON. A failure (or a line or total over the pull caps) destroys the stream,
 * so the bundle lacks its `end` record and a pull refuses it.
 */
export const createPromotionBundleStream = (
  db: Database,
  plan: PromotionBundlePlan,
  onError: (error: unknown) => void,
): Readable => {
  const output = new PassThrough();
  const write = async () => {
    let total = 0;
    for await (const record of promotionBundleRecords(db, plan)) {
      const line = toPromotionLine(record);
      const bytes = Buffer.byteLength(line);
      if (bytes > PROMOTION_MAX_LINE_BYTES) {
        throw overCap('a line', PROMOTION_MAX_LINE_BYTES);
      }
      total += bytes;
      if (total > PROMOTION_MAX_BUNDLE_BYTES) {
        throw overCap('a size', PROMOTION_MAX_BUNDLE_BYTES);
      }
      await writeText(output, line);
    }
  };
  write()
    .then(() => output.end())
    .catch((error: unknown) => {
      onError(error);
      output.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  return output;
};
