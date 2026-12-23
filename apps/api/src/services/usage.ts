import { isModelDefinition, type FieldDefinition } from '@shapio/schema';
import { modelNotFound, resolveModelById } from '../content/model.js';
import { relationTargetFor } from '../content/relationTarget.js';
import type { Database } from '../db/index.js';
import * as apiTokensRepository from '../repositories/apiTokens.js';
import type { PinnedTokenRow } from '../repositories/apiTokens.js';
import * as sitesRepository from '../repositories/sites.js';
import * as usageRepository from '../repositories/usage.js';
import type { FieldUsageRow, SchemaVersionReaderRow, UsageSelection } from '../repositories/usage.js';
import type { SchemaSnapshot } from '../schema/snapshot.js';
import type { UsageBatch } from '../usage/aggregator.js';
import { TOKEN_PRINCIPAL_PREFIX, usageDayOf } from '../usage/keys.js';
import type { SiteRef } from './actorContext.js';

/**
 * Field usage from delivery traffic: who reads which fields, from the daily
 * counters the usage aggregator flushes. Used by the usage API and by change-set reviews (the consumers
 * of fields a breaking change affects).
 */
const DAY_MS = 24 * 60 * 60 * 1000;

/** The usage API's window when `days` is not given. */
export const DEFAULT_USAGE_DAYS = 7;

/** The first day (UTC, inclusive) of a window of `days` days ending today. */
export const windowStartDay = (days: number, now: Date = new Date()): string =>
  usageDayOf(new Date(now.getTime() - (Math.max(days, 1) - 1) * DAY_MS));

type FieldPrincipalUsage = {
  /** The site the reads were made on (a token is on one site; anonymous readers are counted per site). */
  site: SiteRef;
  /** `token:<id>`, `app_users` or `anonymous`. */
  principalKey: string;
  /** The API token's name (tokens only, while the token exists). */
  tokenName?: string;
  reads: number;
  lastReadAt: Date;
  /** `explicit` when any of these reads selected the field; `implicit` when all asked for the whole model. */
  selection: UsageSelection;
};

/** Readers on sites the viewer may not see in detail: how many, and how many reads. */
type OtherSitesUsage = { consumers: number; reads: number };

type FieldConsumers = {
  fieldId: string;
  principals: FieldPrincipalUsage[];
  /** Null when the viewer sees every site; otherwise the anonymous totals of the other sites. */
  otherSites: OtherSitesUsage | null;
};

/**
 * Sums rows per (site, principal); `explicit` wins over `implicit` (the reader named the field at least
 * once).
 */
const byPrincipal = (rows: readonly FieldUsageRow[]): FieldPrincipalUsage[] => {
  const merged = new Map<string, FieldPrincipalUsage>();
  for (const row of rows) {
    const key = `${row.siteId}\u0000${row.principalKey}`;
    const known = merged.get(key);
    if (!known) {
      merged.set(key, {
        site: { id: row.siteId, key: row.siteKey },
        principalKey: row.principalKey,
        ...(row.tokenName !== null ? { tokenName: row.tokenName } : {}),
        reads: row.reads,
        lastReadAt: row.lastReadAt,
        selection: row.selection,
      });
      continue;
    }
    known.reads += row.reads;
    known.lastReadAt = row.lastReadAt > known.lastReadAt ? row.lastReadAt : known.lastReadAt;
    known.selection =
      known.selection === 'explicit' || row.selection === 'explicit' ? 'explicit' : 'implicit';
  }
  return [...merged.values()].sort((a, b) => b.reads - a.reads);
};

const pathInvolves = (fieldPath: string, fieldId: string) => fieldPath.split('.').includes(fieldId);

/**
 * Which sites' readers a viewer sees in detail: every site for a network viewer (roles on
 * every site, or a network token), otherwise their own site, with the other sites as anonymous totals.
 */
type ConsumersView = {
  siteId: string;
  network: boolean;
  /**
   * Fields of the site's own definitions: only this site can read them, so their readers
   * are this site's, with no other-site totals (counters left from before a scope change are dropped).
   */
  siteFieldIds?: ReadonlySet<string>;
};

const otherSitesOf = (principals: readonly FieldPrincipalUsage[]): OtherSitesUsage => ({
  consumers: principals.length,
  reads: principals.reduce((sum, principal) => sum + principal.reads, 0),
});

/**
 * Who read each of `fieldIds` in the last `days` days (today included), most reads first, on every site (the
 * schema is shared, so a breaking change affects every site's readers). A field counts as read when it was
 * read directly, as a populated relation's target field, or as a relation whose targets were read through.
 * Every requested field is in the result, with no principals when unread.
 */
export const consumersOf = async (
  fieldIds: readonly string[],
  days: number,
  view: ConsumersView,
): Promise<FieldConsumers[]> => {
  const rows = await usageRepository.fieldUsageForFields(fieldIds, windowStartDay(days));
  return fieldIds.map((fieldId) => {
    const principals = byPrincipal(rows.filter((row) => pathInvolves(row.fieldPath, fieldId)));
    if (view.siteFieldIds?.has(fieldId)) {
      return {
        fieldId,
        principals: principals.filter((principal) => principal.site.id === view.siteId),
        otherSites: null,
      };
    }
    if (view.network) {
      return { fieldId, principals, otherSites: null };
    }
    return {
      fieldId,
      principals: principals.filter((principal) => principal.site.id === view.siteId),
      otherSites: otherSitesOf(principals.filter((principal) => principal.site.id !== view.siteId)),
    };
  });
};

type ModelFieldUsage = {
  fieldPath: string;
  /** API keys along the path in the current schema (`author.name`); null when a field no longer exists. */
  apiKeyPath: string | null;
  reads: number;
  lastReadAt: Date;
  principals: FieldPrincipalUsage[];
};

type PrincipalUsageSummary = {
  principalKey: string;
  tokenName?: string;
  requests: number;
  lastReadAt: Date;
  /** The snapshot this principal last pinned with `snapshot`; null when it reads the live content. */
  lastSnapshot: number | null;
};

type ModelUsage = {
  modelId: string;
  days: number;
  /** First day counted (UTC, inclusive). */
  since: string;
  fields: ModelFieldUsage[];
  /** The principals that read this model's fields, with their request totals (all models) and pins. */
  principals: PrincipalUsageSummary[];
};

const fieldsOf = (snapshot: SchemaSnapshot, modelId: string): readonly FieldDefinition[] =>
  resolveModelById(snapshot, modelId)?.definition.fields ?? [];

/** `relId.subId` → `author.name` through the current schema; null if any step no longer exists. */
const apiKeyPathOf = (snapshot: SchemaSnapshot, modelId: string, fieldPath: string): string | null => {
  const [first, second] = fieldPath.split('.');
  const field = fieldsOf(snapshot, modelId).find((candidate) => candidate.id === first);
  if (!field) {
    return null;
  }
  if (second === undefined) {
    return field.apiKey;
  }
  const target =
    field.type === 'relation'
      ? targetFieldsOf(snapshot, field.settings.target).find((candidate) => candidate.id === second)
      : undefined;
  return target ? `${field.apiKey}.${target.apiKey}` : null;
};

/**
 * The fields a relation's targets may have: the target model's, or (a relation to an interface or to any
 * entry) every model's it accepts, since a read counts a target's field under its own ID.
 */
const targetFieldsOf = (snapshot: SchemaSnapshot, target: string): readonly FieldDefinition[] => {
  const accepted = relationTargetFor(snapshot, target);
  if (accepted.kind === 'model') {
    return fieldsOf(snapshot, target);
  }
  const modelIds =
    accepted.kind === 'interface'
      ? accepted.modelIds
      : snapshot.definitions.flatMap(({ definition }) =>
          isModelDefinition(definition) ? [definition.id] : [],
        );
  return modelIds.flatMap((modelId) => fieldsOf(snapshot, modelId));
};

/**
 * `GET /api/admin/usage/fields`: per field of one model, reads by principal on the request's site, plus
 * per-principal totals there.
 */
export const modelUsage = async (
  snapshot: SchemaSnapshot,
  site: SiteRef,
  modelId: string,
  days: number,
): Promise<ModelUsage> => {
  if (!resolveModelById(snapshot, modelId)) {
    throw modelNotFound(modelId);
  }
  const since = windowStartDay(days);
  // A parent's fields are read through its kinds too: their reads of inherited fields count here.
  const kinds = snapshot.descendants(modelId);
  const rows = await usageRepository.fieldUsageForModel(site.id, modelId, since, undefined, {
    modelIds: kinds,
    fieldIds: fieldsOf(snapshot, modelId).map((field) => field.id),
  });
  const paths = [...new Set(rows.map((row) => row.fieldPath))];
  const fields = paths
    .map((fieldPath) => {
      const principals = byPrincipal(rows.filter((row) => row.fieldPath === fieldPath));
      return {
        fieldPath,
        apiKeyPath: apiKeyPathOf(snapshot, modelId, fieldPath),
        reads: principals.reduce((sum, principal) => sum + principal.reads, 0),
        lastReadAt: new Date(Math.max(...principals.map((principal) => principal.lastReadAt.getTime()))),
        principals,
      };
    })
    .sort((a, b) => b.reads - a.reads);
  const readers = new Set(rows.map((row) => row.principalKey));
  const principals = (await usageRepository.principalSummaries(site.id, since))
    .filter((summary) => readers.has(summary.principalKey))
    .map(({ tokenName, ...summary }) => ({ ...summary, ...(tokenName !== null ? { tokenName } : {}) }));
  return { modelId, days, since, fields, principals };
};

/** Rows per upsert statement: 7 parameters per row stays well under PostgreSQL's 65,535 per statement. */
const UPSERT_CHUNK = 5000;

const chunks = <T>(rows: readonly T[]): T[][] => {
  const out: T[][] = [];
  for (let index = 0; index < rows.length; index += UPSERT_CHUNK) {
    out.push(rows.slice(index, index + UPSERT_CHUNK));
  }
  return out;
};

const byKey =
  <T>(key: (row: T) => string) =>
  (a: T, b: T) =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;

/**
 * Writes one aggregator flush in one transaction: multi-row upserts, chunked only past UPSERT_CHUNK rows.
 * Rows go in key order, so two instances flushing overlapping keys lock them in the same order (no deadlock).
 * Counters of a site deleted since they were read are left out: the site's usage went with it, and one such
 * row would otherwise fail every flush (the site foreign key) until the server restarts.
 */
export const writeUsageBatch = (database: Database, batch: UsageBatch): Promise<void> =>
  database.transaction().execute(async (trx) => {
    const live = await sitesRepository.findExistingIds(
      [
        ...new Set(
          [...batch.fieldReads, ...batch.tokenReads, ...batch.schemaVersionReads].map((row) => row.siteId),
        ),
      ],
      trx,
    );
    const fieldReads = batch.fieldReads
      .filter((row) => live.has(row.siteId))
      .sort(
        byKey((row) =>
          [row.day, row.siteId, row.modelId, row.fieldPath, row.principalKey, row.selection].join('\u0000'),
        ),
      );
    const tokenReads = batch.tokenReads
      .filter((row) => live.has(row.siteId))
      .sort(byKey((row) => [row.day, row.siteId, row.principalKey].join('\u0000')));
    const schemaVersionReads = batch.schemaVersionReads
      .filter((row) => live.has(row.siteId))
      .sort(
        byKey((row) =>
          // Zero-padded, so versions sort as numbers in the string key.
          [row.day, row.siteId, row.principalKey, String(row.schemaVersion).padStart(10, '0')].join('\u0000'),
        ),
      );
    for (const rows of chunks(fieldReads)) {
      await usageRepository.upsertFieldReads(rows, trx);
    }
    for (const rows of chunks(tokenReads)) {
      await usageRepository.upsertTokenReads(rows, trx);
    }
    for (const rows of chunks(schemaVersionReads)) {
      await usageRepository.upsertSchemaVersionReads(rows, trx);
    }
  });

type SchemaVersionReader = {
  principalKey: string;
  tokenName?: string;
  /** The schema version the reader's latest request was served at. */
  schemaVersion: number;
  /** The version is the token's pin, not one the client sends. */
  pinned: boolean;
  lastReadAt: Date;
};

/** A reader on a schema version; `lastReadAt` null: a pinned token that has not read at its pin yet. */
export type VersionReaderRow = Omit<SchemaVersionReaderRow, 'lastReadAt'> & {
  lastReadAt: Date | null;
  /** The version is the token's pin, not one the client sends. */
  pinned: boolean;
  /** A network token (it may read every workspace); listed on each workspace it reads or may read. */
  network: boolean;
};

/** The workspaces an unread pinned token is listed on: its own, or for a network token each one given. */
const pinWorkspaces = async (
  pin: PinnedTokenRow,
  siteIds: readonly string[] | undefined,
  allSites: () => Promise<ReadonlyArray<{ id: string; key: string }>>,
): Promise<ReadonlyArray<{ id: string; key: string }>> => {
  if (pin.siteId !== null) {
    return pin.siteKey === null ? [] : [{ id: pin.siteId, key: pin.siteKey }];
  }
  const sites = await allSites();
  return siteIds === undefined ? sites : sites.filter((site) => siteIds.includes(site.id));
};

/**
 * Readers on these workspaces (every workspace when omitted) by the schema version their latest request was
 * served at: the version it named, or its token's pin. A pinned token is listed at its CURRENT pin: reads it
 * made at another version before the pin last changed do not list it there. `includeUnread`: live tokens
 * pinned to a version that have not read at it are declared older clients too, listed at their pin with
 * `lastReadAt` null; a network token on each of these workspaces it has not read on.
 */
export const schemaVersionReadersWithPins = async (
  siteIds: readonly string[] | undefined,
  { includeUnread }: { includeUnread: boolean },
  executor?: Database,
): Promise<VersionReaderRow[]> => {
  const [rows, pins] = await Promise.all([
    usageRepository.latestSchemaVersions(siteIds, executor),
    apiTokensRepository.listPinned(siteIds, new Date(), executor),
  ]);
  const pinOf = new Map(pins.map((pin) => [`${TOKEN_PRINCIPAL_PREFIX}${pin.id}`, pin]));
  const readers: VersionReaderRow[] = rows.flatMap((row) => {
    const pin = pinOf.get(row.principalKey);
    const atPin = pin?.pinnedSchemaVersion === row.schemaVersion;
    // Read at another version before the pin last changed: the token is on its new pin, listed there below.
    // (A read after it that names another version is the client's own choice and is listed as read.)
    if (pin && !atPin && row.lastReadAt < pin.updatedAt) {
      return [];
    }
    return [{ ...row, pinned: atPin, network: pin !== undefined && pin.siteId === null }];
  });
  if (!includeUnread) {
    return readers;
  }
  let sites: Promise<ReadonlyArray<{ id: string; key: string }>> | undefined;
  const allSites = () =>
    (sites ??= sitesRepository
      .list(executor)
      .then((list) => list.map((site) => ({ id: site.id, key: site.key }))));
  const listed = new Set(readers.map((row) => `${row.siteId}|${row.principalKey}`));
  for (const pin of pins) {
    const principalKey = `${TOKEN_PRINCIPAL_PREFIX}${pin.id}`;
    for (const site of await pinWorkspaces(pin, siteIds, allSites)) {
      if (listed.has(`${site.id}|${principalKey}`)) {
        continue;
      }
      readers.push({
        siteId: site.id,
        siteKey: site.key,
        principalKey,
        tokenName: pin.name,
        schemaVersion: pin.pinnedSchemaVersion,
        lastReadAt: null,
        pinned: true,
        network: pin.siteId === null,
      });
    }
  }
  return readers;
};

/** Readers of a site whose latest request was served at a named or pinned schema version, most recent first. */
export const schemaVersionReaders = async (site: SiteRef): Promise<SchemaVersionReader[]> =>
  (await schemaVersionReadersWithPins([site.id], { includeUnread: false })).flatMap((row) =>
    row.lastReadAt === null
      ? []
      : [
          {
            principalKey: row.principalKey,
            ...(row.tokenName !== null ? { tokenName: row.tokenName } : {}),
            schemaVersion: row.schemaVersion,
            pinned: row.pinned,
            lastReadAt: row.lastReadAt,
          },
        ],
  );
