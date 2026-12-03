import type { Readable } from 'node:stream';
import type { FastifyBaseLogger } from 'fastify';
import { EXPORT_ACTION, PROMOTION_INCOMING_PAGE_LIMIT } from '../constants/promotion.js';
import { schemaVersionToken } from '../constants/schemaLens.js';
import { SHAPIO_VERSION } from '../constants/version.js';
import {
  createPromotionBundleStream,
  exportableSeqOf,
  planPromotionBundle,
  type PromotionBundlePlan,
  type PromotionBundleSource,
} from '../content/promotion/bundle.js';
import { readPromotedFrom, type PromotedFrom } from '../content/promotion/format.js';
import { StreamClosedError } from '../content/transfer/ndjson.js';
import type { Database } from '../db/index.js';
import { AppError } from '../helpers/appError.js';
import type { MediaStorage, StorageDriver } from '../media/types.js';
import type { Principal } from '../permissions/types.js';
import * as adminRolesRepository from '../repositories/adminRoles.js';
import * as changeSetsRepository from '../repositories/changeSets.js';
import * as mediaAssetsRepository from '../repositories/mediaAssets.js';
import * as publicationsRepository from '../repositories/publications.js';
import * as schemaVersionsRepository from '../repositories/schemaVersions.js';
import * as sitesRepository from '../repositories/sites.js';
import { createLru } from '../schema/lens/lru.js';
import type { SchemaSnapshot } from '../schema/snapshot.js';
import type { SiteActorContext } from './actorContext.js';
import { recordAudit } from './audit.js';
import { changeSetNotFound } from './changeSetViews.js';

/**
 * What an instance pulling change sets reads from this one (plan promotion §4.1): capabilities, the shipped
 * sets, a set's bundle and the media files that bundle references. Read-only; the routes need
 * `changes.export` and nothing else, so a token holding only that reads shipped sets of its workspace and
 * nothing more. Another workspace's set reads as not found.
 */
export type PromotionExportContext = SiteActorContext & {
  db: Database;
  site: { id: string; key: string };
  /** The workspace's current schema view. */
  snapshot: SchemaSnapshot;
  storage: MediaStorage;
  /** This instance's public URL with its base path. */
  publicUrl: string;
  log: FastifyBaseLogger;
};

export type PromotionCapabilities = {
  shapioVersion: string;
  workspace: { key: string; name: string };
  schemaVersion: string;
  snapshot: number;
  exportOnly: boolean;
};

export type ShippedChangeSetSummary = {
  id: string;
  title: string;
  shippedAt: string;
  shippedSeq: number;
  counts: { entries: number; schema: number };
  promotedFrom: PromotedFrom | null;
};

const roleIdsOf = (principal: Principal): readonly string[] => {
  switch (principal.kind) {
    case 'admin':
      return principal.roleIds;
    case 'token':
      return [principal.roleId];
    default:
      return [];
  }
};

/**
 * The caller is an admin token bound to this one workspace whose role holds `changes.export` and nothing else
 * (a pulling instance warns otherwise): a network token reads every workspace, an admin user or a wider role
 * reads more than shipped sets.
 */
const isExportOnly = async (context: PromotionExportContext): Promise<boolean> => {
  if (context.actor.kind !== 'token' || context.actor.siteId !== context.site.id) {
    return false;
  }
  const grants = await adminRolesRepository.listPermissionsForRoles(roleIdsOf(context.actor), context.db);
  return grants.length > 0 && grants.every((grant) => grant.action === EXPORT_ACTION);
};

export const getCapabilities = async (context: PromotionExportContext): Promise<PromotionCapabilities> => {
  const [site, schemaId, schemaVersion, snapshot, exportOnly] = await Promise.all([
    sitesRepository.findById(context.site.id, context.db),
    schemaVersionsRepository.getSchemaId(context.db),
    schemaVersionsRepository.getSchemaVersion(context.db),
    publicationsRepository.currentSeq(context.site.id, context.db),
    isExportOnly(context),
  ]);
  return {
    shapioVersion: SHAPIO_VERSION,
    workspace: { key: context.site.key, name: site?.name ?? context.site.key },
    schemaVersion: schemaVersionToken(schemaId, schemaVersion),
    snapshot,
    exportOnly,
  };
};

// ---- Shipped sets ----

type ListCursor = { createdAt: string; id: string };

const invalidCursor = () => new AppError(400, 'INVALID_CURSOR', 'The cursor is not valid');

const decodeCursor = (cursor: string | undefined): { createdAt: Date; id: string } | undefined => {
  if (!cursor) {
    return undefined;
  }
  let parsed: Partial<ListCursor>;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<ListCursor>;
  } catch {
    throw invalidCursor();
  }
  const createdAt = new Date(parsed.createdAt ?? '');
  if (typeof parsed.id !== 'string' || Number.isNaN(createdAt.getTime())) {
    throw invalidCursor();
  }
  return { createdAt, id: parsed.id };
};

const encodeCursor = (row: { created_at: Date; id: string }) =>
  Buffer.from(JSON.stringify({ createdAt: row.created_at.toISOString(), id: row.id })).toString('base64url');

/**
 * The workspace's shipped sets that have a snapshot, newest first. A page may hold fewer than `limit` sets:
 * sets shipped before change sets recorded their snapshot cannot be pulled and are left out.
 */
export const listShippedChangeSets = async (
  context: PromotionExportContext,
  query: { cursor?: string | undefined; limit?: number | undefined },
): Promise<{ items: ShippedChangeSetSummary[]; nextCursor: string | null }> => {
  const limit = Math.min(query.limit ?? PROMOTION_INCOMING_PAGE_LIMIT, PROMOTION_INCOMING_PAGE_LIMIT);
  const after = decodeCursor(query.cursor);
  const rows = await changeSetsRepository.list(
    { siteId: context.site.id, statuses: ['shipped'], limit: limit + 1, ...(after ? { after } : {}) },
    context.db,
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page
      .filter((row) => row.shipped_seq !== null)
      .map((row) => ({
        id: row.id,
        title: row.title,
        shippedAt: (row.shipped_at ?? row.updated_at).toISOString(),
        shippedSeq: Number(row.shipped_seq),
        counts: { entries: Number(row.entry_items ?? 0), schema: Number(row.schema_items ?? 0) },
        promotedFrom: row.promoted_from === null ? null : readPromotedFrom(row.promoted_from),
      })),
    nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
  };
};

// ---- Bundle and media ----

/**
 * Plans of recently exported sets, by workspace and set. A shipped set's bundle is built from immutable
 * history, so its plan never changes; the media route reads the plan to know which files the bundle names
 * without hashing every item again for each of a pull's files. Per process.
 */
const PLAN_CACHE_SIZE = 16;
const plans = createLru<string, PromotionBundlePlan>(PLAN_CACHE_SIZE);

/** Drops cached plans (tests). */
export const clearPromotionPlanCache = (): void => plans.clear();

const sourceOf = async (context: PromotionExportContext): Promise<PromotionBundleSource> => ({
  db: context.db,
  site: context.site,
  current: context.snapshot,
  storage: context.storage,
  publicUrl: context.publicUrl,
  schemaId: await schemaVersionsRepository.getSchemaId(context.db),
});

/** The workspace's shipped set, or 404 (another workspace's set too), or 409 when it cannot be exported. */
const findExportable = async (context: PromotionExportContext, changeSetId: string) => {
  const row = await changeSetsRepository.findOnSite(context.site.id, changeSetId, context.db);
  if (!row) {
    throw changeSetNotFound(changeSetId);
  }
  exportableSeqOf(row);
  return row;
};

/** The set's plan, from the cache unless `fresh`; a fresh plan replaces the cached one. */
const planFor = async (
  context: PromotionExportContext,
  changeSetId: string,
  { fresh }: { fresh: boolean },
): Promise<PromotionBundlePlan> => {
  const row = await findExportable(context, changeSetId);
  const key = `${context.site.id}:${row.id}`;
  const cached = fresh ? undefined : plans.get(key);
  if (cached) {
    return cached;
  }
  const plan = await planPromotionBundle(await sourceOf(context), row);
  plans.set(key, plan);
  return plan;
};

/**
 * The bundle of one shipped set, streamed. Everything that can refuse the export (not shipped, missing
 * history, over the caps) is decided before the first byte; the export is audited.
 */
export const exportBundle = async (
  context: PromotionExportContext,
  changeSetId: string,
): Promise<Readable> => {
  // Planned again on every download: the content never changes, but asset details (alt text, a replaced
  // file) may have.
  const plan = await planFor(context, changeSetId, { fresh: true });
  await recordAudit(context.db, {
    actor: context.actor,
    site: context.site,
    action: 'change_set.export',
    target: { type: 'change_set_export', id: changeSetId },
    metadata: { title: plan.header.changeSet.title, counts: plan.counts },
    ...(context.requestId ? { requestId: context.requestId } : {}),
    ...(context.ip ? { ip: context.ip } : {}),
  });
  return createPromotionBundleStream(context.db, plan, (error) => {
    if (!(error instanceof StreamClosedError)) {
      context.log.error({ err: error, changeSetId }, 'change set export failed');
    }
  });
};

const mediaNotFound = (changeSetId: string, assetId: string) =>
  new AppError(404, 'NOT_FOUND', `Change set ${changeSetId} has no media file ${assetId}`, {
    changeSetId,
    assetId,
  });

export type PromotionMediaFile = { stream: Readable; sizeBytes: number; sha256: string; mimeType: string };

/** The original file of an asset the set's bundle names; any other asset is 404. */
export const readMediaFile = async (
  context: PromotionExportContext,
  changeSetId: string,
  assetId: string,
): Promise<PromotionMediaFile> => {
  const find = async (fresh: boolean) => {
    const plan = await planFor(context, changeSetId, { fresh });
    const record = plan.assets.find((asset) => asset.id === assetId);
    const asset = record
      ? await mediaAssetsRepository.findLiveOnSite(context.site.id, assetId, context.db)
      : undefined;
    return { record, asset };
  };
  let { record, asset } = await find(false);
  // A file replaced since the plan was cached: plan again, so the checksum sent is the current file's.
  if (record && asset && asset.storage_key !== record.storageKey) {
    ({ record, asset } = await find(true));
  }
  if (!record || !asset) {
    throw mediaNotFound(changeSetId, assetId);
  }
  const adapter = context.storage.get(asset.storage_driver as StorageDriver);
  return {
    stream: await adapter.getStream(asset.storage_key),
    sizeBytes: Number(asset.size_bytes),
    sha256: record.sha256,
    mimeType: asset.mime_type,
  };
};
