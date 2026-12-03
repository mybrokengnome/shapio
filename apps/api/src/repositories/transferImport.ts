import type { ExpressionBuilder, Insertable, Kysely, Transaction } from 'kysely';
import { homedElsewhere } from '../content/homes.js';
import type { ContentData } from '../db/contentData.js';
import { db } from '../db/index.js';
import { timestampParam } from '../db/sql/time.js';
import { nextSequenceValue } from '../db/sql/values.js';
import type { DB, MediaAssets } from '../db/types.js';
import { appUserSiteOf } from './appUsers.js';
import { entryCreatedAtOf, entrySiteOf } from './entries.js';

type Executor = Kysely<DB> | Transaction<DB>;

/**
 * Bundle timestamps go through `timestampParam`, so each database stores them its own way: microseconds kept on
 * PostgreSQL and MySQL, SQLite's fixed millisecond text (the raw text would break its text order).
 */
const nullableStamp = (text: string | null) => (text === null ? null : timestampParam(text));

/**
 * Writes and lookups behind `POST /api/admin/transfer/import` (package L). Imports preserve IDs and
 * timestamps, so these inserts take them explicitly where the regular repositories let the database
 * choose. Everything else (relation edges, media references, the unique registry, the publication log)
 * goes through the same primitives as every content write.
 */

/** Target-side state of entries named in a bundle (live or soft-deleted). */
export const findEntries = (ids: readonly string[], executor: Executor = db) =>
  ids.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('entries')
        .select(['id', 'site_id', 'model_id', 'deleted_at', 'created_by_admin_id', 'owner_app_user_id'])
        .where('id', 'in', ids)
        .execute();

export type TargetEntryRow = Awaited<ReturnType<typeof findEntries>>[number];

const HEAD_COLUMNS = [
  'entry_id',
  'locale',
  'state',
  'revision_id',
  'data',
  'autosaved_at',
  'version',
] as const;

export const findHeads = (entryIds: readonly string[], executor: Executor = db) =>
  entryIds.length === 0
    ? Promise.resolve([])
    : executor.selectFrom('entry_heads').select(HEAD_COLUMNS).where('entry_id', 'in', entryIds).execute();

export type TargetHeadRow = Awaited<ReturnType<typeof findHeads>>[number];

/** The entry's heads, locked for the rest of the transaction. */
export const lockHeads = (entryId: string, trx: Transaction<DB>) =>
  trx
    .selectFrom('entry_heads')
    .select(HEAD_COLUMNS)
    .where('entry_id', '=', entryId)
    .orderBy('locale')
    .orderBy('state')
    .forUpdate()
    .execute();

/** The entry row, whatever its site: the caller refuses another site's entry (`classifyEntry`). */
export const lockEntry = (id: string, trx: Transaction<DB>) =>
  trx
    .selectFrom('entries')
    .select(['id', 'site_id', 'model_id', 'deleted_at'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();

export type ImportedEntryRow = {
  id: string;
  modelId: string;
  /** The root of the model's family (the model itself for a root): where a home workspace is stored. */
  rootModelId: string;
  /**
   * The model and every model it extends (its root included), at the versions the caller's schema read them.
   * A family that moved since (a re-parent) refuses the row as `moved`, so a stale root is never trusted.
   */
  family: ReadonlyArray<{ modelId: string; version: number }>;
  ownerAppUserId: string | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * Rows `insertEntries` refused: a type homed in another workspace, a model the site may not use, or a family
 * that changed since the caller read its schema (`moved`: read the schema again and retry).
 */
export type RefusedEntryRows = { homedElsewhere: Set<string>; outOfScope: Set<string>; moved: Set<string> };

const noneRefused = (): RefusedEntryRows => ({
  homedElsewhere: new Set(),
  outOfScope: new Set(),
  moved: new Set(),
});

/** The model's own version as the caller read it. */
const versionOf = (row: ImportedEntryRow) =>
  row.family.find((member) => member.modelId === row.modelId)?.version ?? -1;

/**
 * The model and its family's root, only if the site may hold entries of it: the model shared or the site's own
 * (plan site-schema), and the root without a home workspace or with this site as its home (plan shared-content
 * D5, D9). The home is stored on the root only, so a child kind is covered through its root; the model must
 * still be at the version the caller read, so its family (and its root) is the one the caller named.
 */
const modelInScope = (row: ImportedEntryRow, siteId: string) => (eb: ExpressionBuilder<DB, 'entries'>) =>
  eb
    .selectFrom('models')
    .select('models.id')
    .where('models.id', '=', row.modelId)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('model_active_versions as active')
          .select('active.model_id')
          .where('active.model_id', '=', row.modelId)
          .where('active.version', '=', versionOf(row)),
      ),
    )
    .where((scope) => scope.or([scope('models.site_id', 'is', null), scope('models.site_id', '=', siteId)]))
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('models as root')
          .select('root.id')
          .where('root.id', '=', row.rootModelId)
          .where((home) =>
            home.or([home('root.home_site_id', 'is', null), home('root.home_site_id', '=', siteId)]),
          ),
      ),
    );

const insertAllowed = async (
  siteId: string,
  rows: readonly ImportedEntryRow[],
  trx: Transaction<DB>,
): Promise<RefusedEntryRows> => {
  const refused = noneRefused();
  // Held until commit: a home, scope, or family change (an update of these rows) waits for this insert, or
  // committed before it and is read here, so no row lands outside its type's home (plan shared-content D9).
  const active = new Map(
    (
      await trx
        .selectFrom('model_active_versions')
        .select(['model_id', 'version'])
        .where('model_id', 'in', [
          ...new Set(rows.flatMap((row) => row.family.map((member) => member.modelId))),
        ])
        .orderBy('model_id')
        .forShare()
        .execute()
    ).map((row) => [row.model_id, row.version]),
  );
  const models = new Map(
    (
      await trx
        .selectFrom('models')
        .select(['id', 'site_id', 'home_site_id'])
        .where('id', 'in', [...new Set(rows.flatMap((row) => [row.modelId, row.rootModelId]))])
        .orderBy('id')
        .forShare()
        .execute()
    ).map((model) => [model.id, model]),
  );
  // The homes as the database holds them now (stored on family roots).
  const rootHomes = { homeOf: (modelId: string) => models.get(modelId)?.home_site_id ?? null };
  const allowed = rows.filter((row) => {
    const model = models.get(row.modelId);
    if (
      !row.family.some((member) => member.modelId === row.rootModelId) ||
      row.family.some((member) => active.get(member.modelId) !== member.version)
    ) {
      refused.moved.add(row.id);
      return false;
    }
    if (homedElsewhere(rootHomes, siteId, row.rootModelId)) {
      refused.homedElsewhere.add(row.id);
      return false;
    }
    if (!model || !models.has(row.rootModelId) || (model.site_id !== null && model.site_id !== siteId)) {
      refused.outOfScope.add(row.id);
      return false;
    }
    return true;
  });
  if (allowed.length > 0) {
    await trx
      .insertInto('entries')
      .values(
        allowed.map((row) => ({
          id: row.id,
          site_id: siteId,
          // Refused by the database too (a required column left empty), whatever the read above found.
          model_id: modelInScope(row, siteId),
          owner_app_user_id: row.ownerAppUserId,
          created_at: timestampParam(row.createdAt),
          updated_at: timestampParam(row.updatedAt),
        })),
      )
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
  }
  return refused;
};

/**
 * Entry rows with their original IDs and timestamps; existing rows are left alone. Rows of a type whose entries
 * live in another workspace, of a model the site may not use, or of a family that changed since the caller's
 * read are not inserted and are returned, checked under the models' rows held for the transaction; the rest
 * of the batch is inserted.
 */
export const insertEntries = async (
  siteId: string,
  rows: readonly ImportedEntryRow[],
  executor: Executor = db,
): Promise<RefusedEntryRows> => {
  if (rows.length === 0) {
    return noneRefused();
  }
  return executor.isTransaction
    ? insertAllowed(siteId, rows, executor as Transaction<DB>)
    : executor.transaction().execute((trx) => insertAllowed(siteId, rows, trx));
};

export const setEntryUpdatedAt = (id: string, updatedAt: string, trx: Executor = db) =>
  trx
    .updateTable('entries')
    .set({ updated_at: timestampParam(updatedAt) })
    .where('id', '=', id)
    .execute();

/** IDs per lookup query, well under every dialect's bound-parameter limit. */
const LOOKUP_CHUNK = 1000;

/** The entry each of these revision IDs belongs to on this instance (IDs not on it are absent). */
export const findRevisionEntries = async (
  ids: readonly string[],
  executor: Executor = db,
): Promise<Map<string, string>> => {
  const owners = new Map<string, string>();
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += LOOKUP_CHUNK) {
    const rows = await executor
      .selectFrom('content_revisions')
      .select(['id', 'entry_id'])
      .where('id', 'in', unique.slice(start, start + LOOKUP_CHUNK))
      .execute();
    for (const row of rows) {
      owners.set(row.id, row.entry_id);
    }
  }
  return owners;
};

/**
 * A revision with its original ID. The caller skips revisions the entry already has; any other existing ID
 * fails the insert (a unique violation), so a head can never end up on another entry's revision.
 */
export const insertRevision = (
  revision: {
    id: string;
    entryId: string;
    locale: string;
    schemaRevisionId: string;
    data: ContentData;
    reason: string;
    parentRevisionId: string | null;
    createdAt: string;
  },
  trx: Executor = db,
) =>
  trx
    .insertInto('content_revisions')
    .values({
      id: revision.id,
      entry_id: revision.entryId,
      locale: revision.locale,
      schema_revision_id: revision.schemaRevisionId,
      data: revision.data,
      reason: revision.reason,
      author_type: 'system',
      author_id: 'transfer',
      parent_revision_id: revision.parentRevisionId,
      created_at: timestampParam(revision.createdAt),
    })
    .execute();

export type ImportedHead = {
  entryId: string;
  modelId: string;
  locale: string;
  state: 'draft' | 'published';
  revisionId: string;
  data: ContentData;
  autosavedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
};

/** A new head exactly as exported (version and timestamps included). */
export const insertHead = (head: ImportedHead, trx: Executor = db) =>
  trx
    .insertInto('entry_heads')
    .values({
      entry_id: head.entryId,
      site_id: entrySiteOf(trx, head.entryId),
      entry_created_at: entryCreatedAtOf(trx, head.entryId),
      model_id: head.modelId,
      locale: head.locale,
      state: head.state,
      revision_id: head.revisionId,
      data: head.data,
      autosaved_at: nullableStamp(head.autosavedAt),
      version: head.version,
      created_at: timestampParam(head.createdAt),
      updated_at: timestampParam(head.updatedAt),
    })
    .execute();

/** Moves an existing head to the imported state: a regular head move (version + 1, new change sequence). */
export const moveHead = (head: ImportedHead, trx: Executor = db) =>
  trx
    .updateTable('entry_heads')
    .set((eb) => ({
      revision_id: head.revisionId,
      data: head.data,
      autosaved_at: nullableStamp(head.autosavedAt),
      version: eb('version', '+', eb.lit(1)),
      change_seq: nextSequenceValue('entry_heads_change_seq'),
      updated_at: timestampParam(head.updatedAt),
    }))
    .where('entry_id', '=', head.entryId)
    .where('locale', '=', head.locale)
    .where('state', '=', head.state)
    .execute();

/** Live entries of these models after `afterId` (keyset), for `--prune`. */
/** Live entries of some models on one site (another site's entries are never an import's to prune). */
export const listLiveEntryIds = async (
  siteId: string,
  modelIds: readonly string[],
  afterId: string | null,
  limit: number,
  executor: Executor = db,
) =>
  modelIds.length === 0
    ? []
    : executor
        .selectFrom('entries')
        .select(['id', 'model_id'])
        .where('site_id', '=', siteId)
        .where('model_id', 'in', modelIds)
        .where('deleted_at', 'is', null)
        .$if(afterId !== null, (qb) => qb.where('id', '>', afterId as string))
        .orderBy('id')
        .limit(limit)
        .execute();

/** Assets by ID in any site (an ID is unique across sites): callers refuse another site's asset. */
export const findAssets = (ids: readonly string[], executor: Executor = db) =>
  ids.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('media_assets')
        .select(['id', 'site_id', 'storage_key', 'checksum_sha256', 'deleted_at'])
        .where('id', 'in', ids)
        .execute();

export type TargetAssetRow = Awaited<ReturnType<typeof findAssets>>[number];

export const insertAsset = (
  asset: Insertable<MediaAssets> & { created_at: string; updated_at: string },
  trx: Executor = db,
) =>
  trx
    .insertInto('media_assets')
    .values({
      ...asset,
      created_at: timestampParam(asset.created_at),
      updated_at: timestampParam(asset.updated_at),
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();

/** Live assets after `afterId` (keyset), for `--prune`. */
/** Live media assets of one site. */
export const listLiveAssetIds = (
  siteId: string,
  afterId: string | null,
  limit: number,
  executor: Executor = db,
) =>
  executor
    .selectFrom('media_assets')
    .select('id')
    .where('site_id', '=', siteId)
    .where('deleted_at', 'is', null)
    .$if(afterId !== null, (qb) => qb.where('id', '>', afterId as string))
    .orderBy('id')
    .limit(limit)
    .execute();

/** Folders by ID, split into this site's and other sites' (IDs are unique across sites). */
export const findFolders = async (siteId: string, ids: readonly string[], executor: Executor = db) => {
  const result = { ids: new Set<string>(), otherSiteIds: new Set<string>() };
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += LOOKUP_CHUNK) {
    const rows = await executor
      .selectFrom('media_folders')
      .select(['id', 'site_id'])
      .where('id', 'in', unique.slice(start, start + LOOKUP_CHUNK))
      .execute();
    for (const row of rows) {
      (row.site_id === siteId ? result.ids : result.otherSiteIds).add(row.id);
    }
  }
  return result;
};

export const insertFolder = (
  siteId: string,
  folder: { id: string; parentId: string | null; name: string; createdAt: string; updatedAt: string },
  trx: Executor = db,
) =>
  trx
    .insertInto('media_folders')
    .values({
      id: folder.id,
      site_id: siteId,
      parent_id: folder.parentId,
      name: folder.name,
      created_at: timestampParam(folder.createdAt),
      updated_at: timestampParam(folder.updatedAt),
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();

/**
 * App users by ID, split into this site's and other sites' (IDs are unique across sites), and the IDs of this
 * site's live accounts holding these emails (case-insensitive; an email is unique per site).
 */
export const findAppUsers = async (
  siteId: string,
  ids: readonly string[],
  emails: readonly string[],
  executor: Executor = db,
) => {
  if (ids.length === 0) {
    return { ids: new Set<string>(), otherSiteIds: new Set<string>(), emails: new Map<string, string>() };
  }
  const byId = await executor
    .selectFrom('app_users')
    .select(['id', 'site_id'])
    .where('id', 'in', ids)
    .execute();
  const byEmail =
    emails.length === 0
      ? []
      : await executor
          .selectFrom('app_users')
          .select((eb) => ['id', eb.fn<string>('lower', ['email']).as('email')])
          .where('site_id', '=', siteId)
          .where((eb) =>
            eb(
              eb.fn<string>('lower', ['email']),
              'in',
              emails.map((email) => email.toLowerCase()),
            ),
          )
          .where('deleted_at', 'is', null)
          .execute();
  return {
    ids: new Set(byId.filter((row) => row.site_id === siteId).map((row) => row.id)),
    otherSiteIds: new Set(byId.filter((row) => row.site_id !== siteId).map((row) => row.id)),
    emails: new Map(byEmail.map((row) => [row.email, row.id])),
  };
};

export const insertAppUser = (
  siteId: string,
  user: {
    id: string;
    email: string;
    name: string;
    passwordHash: string | null;
    confirmedAt: string | null;
    blockedAt: string | null;
    passwordChangedAt: string | null;
    createdAt: string;
    updatedAt: string;
  },
  trx: Executor = db,
) =>
  trx
    .insertInto('app_users')
    .values({
      id: user.id,
      site_id: siteId,
      email: user.email,
      name: user.name,
      password_hash: user.passwordHash,
      confirmed_at: nullableStamp(user.confirmedAt),
      blocked_at: nullableStamp(user.blockedAt),
      password_changed_at: nullableStamp(user.passwordChangedAt),
      created_at: timestampParam(user.createdAt),
      updated_at: timestampParam(user.updatedAt),
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();

export const insertOAuthAccount = (
  account: { appUserId: string; provider: string; providerUserId: string; email: string | null },
  trx: Executor = db,
) =>
  trx
    .insertInto('app_oauth_accounts')
    .values({
      app_user_id: account.appUserId,
      // A copy of the account's site (app users are per site).
      site_id: appUserSiteOf(trx, account.appUserId),
      provider: account.provider,
      provider_user_id: account.providerUserId,
      email: account.email,
    })
    .onConflict((oc) => oc.doNothing())
    .execute();

/** Statuses of planned schema changes the import waits for. */
export const findSchemaChangeStatuses = (ids: readonly string[], executor: Executor = db) =>
  ids.length === 0
    ? Promise.resolve([])
    : executor
        .selectFrom('schema_change_jobs')
        .select(['id', 'status', 'error'])
        .where('id', 'in', ids)
        .execute();

export const hasLiveEntries = async (executor: Executor = db): Promise<boolean> =>
  (await executor
    .selectFrom('entries')
    .select('id')
    .where('deleted_at', 'is', null)
    .limit(1)
    .executeTakeFirst()) !== undefined;
