import {
  effectiveLayout,
  effectiveTitleField,
  isInterfaceDefinition,
  isModelDefinition,
  type ModelDefinition,
} from '@shapio/schema';
import type { Kysely, RawBuilder, Transaction } from 'kysely';
import { schemaVersionToken } from '../constants/schemaLens.js';
import type { MemberReads } from '../content/compiler/compile.js';
import { compileModelRowFilters, everyRowReadMask, maskAllows } from '../content/compiler/policy.js';
import { queryInvalid } from '../content/compiler/types.js';
import { snapshotInvalid } from '../content/errors.js';
import { rowPrincipalOf } from '../content/homes.js';
import { modelRouteOf } from '../content/model.js';
import type { Database } from '../db/index.js';
import type { DB } from '../db/types.js';
import { AppError } from '../helpers/appError.js';
import type { FieldMask, Principal, RowFilter } from '../permissions/types.js';
import * as contentQueriesRepository from '../repositories/contentQueries.js';
import * as contentRevisionsRepository from '../repositories/contentRevisions.js';
import * as publicationsRepository from '../repositories/publications.js';
import * as schemaVersionsRepository from '../repositories/schemaVersions.js';
import * as sharedEntriesRepository from '../repositories/sharedEntries.js';
import * as snapshotDiffRepository from '../repositories/snapshotDiff.js';
import type {
  SnapshotChangeKind,
  SnapshotDiffArm,
  SnapshotEntryChange,
} from '../repositories/snapshotDiff.js';
import { familyHomesAtVersion } from '../schema/lens/views.js';
import type { SchemaSnapshot } from '../schema/snapshot.js';
import { activeLens, type ContentServiceContext } from './contentAccess.js';

/**
 * The snapshot diff API (plan developer-face §5): which entries' live content changed between two
 * publication sequence numbers, for incremental site builds. Delivery principals see only models they may
 * read. Row filters (e.g. `ownedByPrincipal`) are evaluated on the entry as it is now, i.e. at `to` when
 * `to` is the current snapshot; an entry the caller may read now but not at `from` (or the reverse) is
 * judged by its state now. The response names entries and locales, never values, so read masks do not
 * apply: an entry whose only change is in a field the caller cannot read is still listed as `updated`.
 *
 * Old snapshots are diffed as recorded. When the schema version differs between the two ends, clients
 * should rebuild the affected models rather than trust per-entry changes (fields may have been added,
 * converted or removed without new publications); locale deletion rewrites history.
 *
 * Shared entries (plan shared-content, D3): on a workspace that reads them, the diff also lists the home's
 * entries that changed between the home numbers the two ends are linked to (`sharedEntryDiffArms`). `recent`
 * counts the workspace's own entries only; a window it finds still covers the home's changes in it.
 */
export const SNAPSHOT_CHANGES_DEFAULT_LIMIT = 100;
export const SNAPSHOT_CHANGES_MAX_LIMIT = 500;

export type SnapshotChangeView = {
  id: string;
  modelId: string;
  /** The model's API ID (GraphQL, admin API). */
  modelKey: string;
  /** The model's delivery route key (`/api/content/<routeKey>`). */
  routeKey: string;
  /**
   * The entry's title from its revision live at `to` (at `from` when it was unpublished), in the default
   * locale when that changed, else the first changed locale; null without a title field, a readable one
   * or a value.
   */
  title: string | null;
  /** The cover image's media asset ID from the same revision, when the model has a readable cover. */
  coverMediaId: string | null;
  /**
   * The plurals of the interfaces the entry's model implements, inherited ones included (`[]` when none), so
   * a build can revalidate the interface lists the entry appears in (plan interfaces).
   */
  interfaces: string[];
  locales: Array<{
    locale: string;
    change: SnapshotChangeKind;
    /** The revision live at `to`, or the one live at `from` for `unpublished` (open it in the admin). */
    revisionId: string | null;
  }>;
};

export type SnapshotChangesPage = {
  from: number;
  to: number;
  /** The schema version recorded with each end's snapshot; null when none was recorded. */
  schemaVersions: { from: number | null; to: number | null };
  items: SnapshotChangeView[];
  /** Pass as `after` for the next page; null on the last page. */
  nextCursor: string | null;
};

/**
 * Exactly one of `from` and `recent`. `recent: N` starts the diff where it covers the last N entries the
 * caller may read that went live or were updated (still live at `to`), however many schema-only snapshots
 * came after them; the page's `from` says where that was.
 */
export type SnapshotChangesQuery = {
  from?: number | undefined;
  recent?: number | undefined;
  to?: number | undefined;
  after?: string | undefined;
  limit?: number | undefined;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `readMask`: the fields readable on every row (titles are shown without the entry's ownership at hand). */
export type ReadableModel = { definition: ModelDefinition; rowFilter: RowFilter | null; readMask: FieldMask };

/**
 * Models the caller may read. An authenticated caller (session, token, app user) with none (or an instance
 * with no models yet) gets empty results, never an error. Anonymous callers with nothing readable get 401,
 * as the delivery routes answer them when the `public` role grants nothing.
 */
export const readableModels = async (context: ContentServiceContext): Promise<ReadableModel[]> => {
  const models = context.snapshot.definitions
    .map((active) => active.definition)
    .filter((definition): definition is ModelDefinition => isModelDefinition(definition));
  const readable: ReadableModel[] = [];
  for (const definition of models) {
    const policy = await context.permissions.evaluate(context.actor, {
      action: 'read',
      modelId: definition.id,
    });
    if (policy.allowed) {
      // Effective fields: an inherited title field describes a kind's entries too (plan polymorphic-types).
      readable.push({
        definition: context.snapshot.resolve(definition.id) ?? definition,
        rowFilter: policy.rowFilter,
        readMask: everyRowReadMask(policy),
      });
    }
  }
  if (readable.length === 0 && context.actor.kind === 'anonymous') {
    throw new AppError(401, 'UNAUTHENTICATED', 'Snapshots need a delivery token');
  }
  return readable;
};

type Describe = (item: SnapshotEntryChange) => { title: string | null; coverMediaId: string | null };

/** The revision an entry is described from: the default locale's when it changed, else the first. */
const revisionOf = (item: SnapshotEntryChange, defaultLocale: string): string | null => {
  const locale = item.locales.find((candidate) => candidate.locale === defaultLocale) ?? item.locales[0];
  return locale ? (locale.toRevisionId ?? locale.fromRevisionId) : null;
};

/**
 * Title and cover per changed entry, read from one revision each (one query for the page). Fields the
 * caller's read mask hides are left out.
 */
const describeEntries = async (
  items: readonly SnapshotEntryChange[],
  models: ReadonlyMap<string, ReadableModel>,
  defaultLocale: string,
  executor: Transaction<DB>,
): Promise<Describe> => {
  const revisionIds = [...new Set(items.flatMap((item) => revisionOf(item, defaultLocale) ?? []))];
  const rows = await contentRevisionsRepository.findDataByIds(revisionIds, executor);
  const dataById = new Map(rows.map((row) => [row.id, row.data as Record<string, unknown>]));
  return (item) => {
    const model = models.get(item.modelId);
    const revisionId = revisionOf(item, defaultLocale);
    const data = revisionId ? dataById.get(revisionId) : undefined;
    if (!model || !data) {
      return { title: null, coverMediaId: null };
    }
    const titleField = effectiveTitleField(model.definition);
    const cover = effectiveLayout(model.definition).cover;
    const title = titleField && maskAllows(model.readMask, titleField) ? data[titleField.id] : undefined;
    const coverId = cover && maskAllows(model.readMask, cover) ? data[cover.id] : undefined;
    return {
      title:
        typeof title === 'string' && title.trim() !== ''
          ? title
          : typeof title === 'number'
            ? String(title)
            : null,
      coverMediaId: typeof coverId === 'string' ? coverId : null,
    };
  };
};

/** The route keys (plurals) of the interfaces a model implements in the view, its ancestors' included. */
const interfacePluralsOf = (view: SchemaSnapshot, modelId: string): string[] =>
  view.interfacesOf(modelId).flatMap((interfaceId) => {
    const definition = view.byId.get(interfaceId)?.definition;
    return definition && isInterfaceDefinition(definition) ? [definition.pluralApiKey] : [];
  });

/**
 * A model as the call names it: today's, or through a schema lens the client's version's (plan schema-lenses);
 * undefined when that version does not know it.
 */
const namedModel = (
  context: ContentServiceContext,
  model: ModelDefinition,
): { view: SchemaSnapshot; definition: ModelDefinition } | undefined => {
  const lens = activeLens(context);
  if (!lens) {
    return { view: context.snapshot, definition: model };
  }
  const definition = lens.view.byId.get(model.id)?.definition;
  return definition && isModelDefinition(definition) ? { view: lens.view, definition } : undefined;
};

type DiffArmsInput = {
  /** The instance database, for the schema history (`familyHomesAtVersion`, cached). */
  db: Database;
  /** The reading workspace. */
  siteId: string;
  from: number;
  to: number;
  /** The models to cover (the ones the caller may read). */
  modelIds: readonly string[];
};

/**
 * The home logs a workspace's diff from `from` to `to` covers (plan shared-content, D3). Each end reads a
 * model's entries where the schema version recorded with it put them (`schema_activations.home_site_id`),
 * at the home number linked to that end (`shared_content_links`; none linked: nothing live). A model homed
 * in the same home at both ends diffs that home between the two linked numbers; a model whose home changed
 * lists the old home's entries as unpublished and the new home's as published. Models read from the
 * workspace itself are its own log's (`listChanges`' own arm).
 */
export const sharedEntryDiffArms = async (
  input: DiffArmsInput,
  executor: Kysely<DB> | Transaction<DB>,
): Promise<SnapshotDiffArm[]> => {
  const { siteId, from, to, modelIds } = input;
  if (to <= from || modelIds.length === 0) {
    return [];
  }
  const versions = await snapshotDiffRepository.schemaVersionsAt(siteId, [from, to], executor);
  const versionFrom = versions.get(from) ?? null;
  const versionTo = versions.get(to) ?? null;
  const known = [versionFrom, versionTo].filter((version): version is number => version !== null);
  if (known.length === 0) {
    return [];
  }
  // Each end's homes with the families as they were at its version, never today's (a kind that joined or
  // left a homed family since is placed where it was, as pinned reads place it).
  const homes = new Map<number, ReadonlyMap<string, string>>();
  for (const version of new Set(known)) {
    homes.set(version, await familyHomesAtVersion(input.db, siteId, version, executor));
  }
  const homeAt = (version: number | null, modelId: string): string | null => {
    const home = version === null ? undefined : homes.get(version)?.get(modelId);
    return home === undefined || home === siteId ? null : home;
  };
  const homeIds = [...new Set([...homes.values()].flatMap((byModel) => [...byModel.values()]))].filter(
    (home) => home !== siteId,
  );
  if (homeIds.length === 0) {
    return [];
  }
  const seqsFrom = await sharedEntriesRepository.findHomeSeqsAt(siteId, from, homeIds, executor);
  const seqsTo = await sharedEntriesRepository.findHomeSeqsAt(siteId, to, homeIds, executor);
  const arms = new Map<string, { siteId: string; from: number; to: number; modelIds: string[] }>();
  const add = (home: string, armFrom: number, armTo: number, modelId: string) => {
    if (armFrom === armTo) {
      return;
    }
    const key = `${home}:${armFrom}:${armTo}`;
    const arm = arms.get(key) ?? { siteId: home, from: armFrom, to: armTo, modelIds: [] };
    arm.modelIds.push(modelId);
    arms.set(key, arm);
  };
  for (const modelId of modelIds) {
    const homeFrom = homeAt(versionFrom, modelId);
    const homeTo = homeAt(versionTo, modelId);
    if (homeFrom !== null && homeFrom === homeTo) {
      add(homeFrom, seqsFrom.get(homeFrom) ?? 0, seqsTo.get(homeFrom) ?? 0, modelId);
      continue;
    }
    if (homeFrom !== null) {
      add(homeFrom, seqsFrom.get(homeFrom) ?? 0, 0, modelId);
    }
    if (homeTo !== null) {
      add(homeTo, 0, seqsTo.get(homeTo) ?? 0, modelId);
    }
  }
  return [...arms.values()];
};

export type DiffRowFilters = {
  rowFilter: RawBuilder<unknown> | null;
  homeRowFilter: RawBuilder<unknown> | null;
};

/**
 * The diff's row filters (plan shared-content, D5): the caller's row rules on the workspace's own rows, and on
 * rows read from a home's log the rules as `rowPrincipalOf` evaluates them there, so an "own entries" rule
 * never matches a home's row (as the content reads do).
 */
export const diffRowFilters = (
  readable: readonly ReadableModel[],
  actor: Principal,
  homeArms: readonly SnapshotDiffArm[],
): DiffRowFilters => {
  const filters = readable.map((model) => ({ modelId: model.definition.id, rowFilter: model.rowFilter }));
  const homeReads: MemberReads = new Map(
    homeArms.flatMap((arm) =>
      (arm.modelIds ?? []).map(
        (modelId) => [modelId, { siteId: arm.siteId, source: { kind: 'snapshot', seq: arm.to } }] as const,
      ),
    ),
  );
  const homeFilters = filters.filter((filter) => homeReads.has(filter.modelId));
  const [first] = homeFilters;
  // Every model of a home arm is read from another workspace, so `rowPrincipalOf` gives them one principal.
  const homeRowFilter = first
    ? compileModelRowFilters(homeFilters, rowPrincipalOf(actor, homeReads, first.modelId))
    : null;
  return { rowFilter: compileModelRowFilters(filters, actor), homeRowFilter };
};

/** No revision IDs for a home's rows: they are the home's history, which a read-only view never names. */
const revisionIdShown = (siteId: string, item: SnapshotEntryChange, revisionId: string | null) =>
  item.siteId === siteId ? revisionId : null;

const boundedLimit = (limit: number | undefined) =>
  Math.min(Math.max(limit ?? SNAPSHOT_CHANGES_DEFAULT_LIMIT, 1), SNAPSHOT_CHANGES_MAX_LIMIT);

/** `GET /api/snapshots/changes`, GraphQL `_changes`: one page of entries changed between `from` and `to`. */
export const listSnapshotChanges = async (
  context: ContentServiceContext,
  query: SnapshotChangesQuery,
): Promise<SnapshotChangesPage> => {
  if (query.after !== undefined && !UUID.test(query.after)) {
    throw queryInvalid('"after" must be a cursor returned by a previous page');
  }
  if ((query.from === undefined) === (query.recent === undefined)) {
    throw queryInvalid('Pass exactly one of "from" and "recent"');
  }
  const readable = await readableModels(context);
  const byId = new Map(readable.map((model) => [model.definition.id, model]));
  const modelIds = [...byId.keys()];
  const { rowFilter } = diffRowFilters(readable, context.actor, []);
  return contentQueriesRepository.withConsistentRead(async (trx) => {
    const current = await publicationsRepository.currentSeq(context.site.id, trx);
    const to = query.to ?? current;
    if (to > current) {
      throw snapshotInvalid(to, current);
    }
    const from =
      query.from ??
      (await snapshotDiffRepository.recentWindowStart(
        { siteId: context.site.id, to, count: query.recent ?? 0, modelIds, rowFilter },
        trx,
      ));
    if (from < 0 || from > to) {
      throw queryInvalid('"from" must be between 0 and "to"');
    }
    const homeArms = await sharedEntryDiffArms(
      { db: context.db, siteId: context.site.id, from, to, modelIds },
      trx,
    );
    const page = await snapshotDiffRepository.listChanges(
      {
        siteId: context.site.id,
        from,
        to,
        after: query.after,
        limit: boundedLimit(query.limit),
        modelIds,
        ...diffRowFilters(readable, context.actor, homeArms),
        homeArms,
      },
      trx,
    );
    const versions = await snapshotDiffRepository.schemaVersionsAt(context.site.id, [from, to], trx);
    const describe = await describeEntries(page.items, byId, context.snapshot.defaultLocale, trx);
    return {
      from,
      to,
      schemaVersions: { from: versions.get(from) ?? null, to: versions.get(to) ?? null },
      items: page.items.flatMap((item) => {
        const model = byId.get(item.modelId)?.definition;
        // Through a lens, in the names of the client's version; models it does not know are left out.
        const named = model ? namedModel(context, model) : undefined;
        return model && named
          ? [
              {
                id: item.entryId,
                modelId: item.modelId,
                modelKey: named.definition.apiKey,
                routeKey: modelRouteOf(named.view, named.definition).key,
                ...describe(item),
                interfaces: interfacePluralsOf(named.view, item.modelId),
                locales: item.locales.map(({ locale, change, fromRevisionId, toRevisionId }) => ({
                  locale,
                  change,
                  revisionId: revisionIdShown(context.site.id, item, toRevisionId ?? fromRevisionId),
                })),
              },
            ]
          : [];
      }),
      nextCursor: page.nextAfter,
    };
  }, context.db);
};

export type CurrentSnapshot = {
  /** The latest publication sequence number (what an unpinned read serves). */
  snapshot: number;
  /** The active schema version (`system_versions`; what delivery serves now). */
  schemaVersion: number;
  /** When the latest snapshot was published; null when the ledger has no row for it (snapshot 0). */
  publishedAt: Date | null;
  /**
   * The active schema version as `<schemaId>:<version>`, what a client names to read in this shape later
   * (plan schema-lenses); absent where the caller has no schema ID at hand.
   */
  schemaVersionToken?: string;
};

/** `GET /api/snapshots/current`, GraphQL `_snapshot`. */
export const currentSnapshot = async (context: ContentServiceContext): Promise<CurrentSnapshot> => {
  await readableModels(context);
  return contentQueriesRepository.withConsistentRead(async (trx) => {
    const snapshot = await publicationsRepository.currentSeq(context.site.id, trx);
    const publishedAt = await snapshotDiffRepository.snapshotCreatedAt(context.site.id, snapshot, trx);
    // The active version (system_versions), read in the same moment as the sequence. Not the ledger's:
    // metadata-only activations (a label rename) take no snapshot number, so the newest ledger row can
    // carry an older schema version than the live one.
    const schemaVersion = await schemaVersionsRepository.getSchemaVersion(trx);
    const schemaId = context.schemaId ?? (await schemaVersionsRepository.getSchemaId(trx));
    return {
      snapshot,
      schemaVersion,
      publishedAt: publishedAt ?? null,
      schemaVersionToken: schemaVersionToken(schemaId, schemaVersion),
    };
  }, context.db);
};
