import type { Transaction } from 'kysely';
import { CHANGE_SET_EVENTS } from '../constants/publishing.js';
import { entryNotFound } from '../content/errors.js';
import { discardStagedMedia } from '../content/promotion/stagedMedia.js';
import { isForeignKeyViolation } from '../db/sql/errors.js';
import type { DB } from '../db/types.js';
import { AppError } from '../helpers/appError.js';
import { writeOutboxEvent } from '../jobs/outbox.js';
import { adminIdOf, tokenIdOf } from '../publishing/principals.js';
import {
  resolvePublicationTarget,
  type PublicationTarget,
  type PublicationTargetInput,
} from '../publishing/targets.js';
import * as changeSetItemsRepository from '../repositories/changeSetItems.js';
import * as changeSetsRepository from '../repositories/changeSets.js';
import type { ApprovalStatus, ChangeSetStatus } from '../repositories/changeSets.js';
import * as deploymentConnectionsRepository from '../repositories/deploymentConnections.js';
import * as schemaDraftsRepository from '../repositories/schemaDrafts.js';
import type { SchemaContentPorts } from '../schema/planner/contentPorts.js';
import { recordAudit } from './audit.js';
import { loadApprovalSummaries, type ChangeSetApprovalSummaryView } from './changeSetApprovalViews.js';
import { listAwaitingMe } from './changeSetAwaiting.js';
import {
  actorNamesFor,
  changeSetLocked,
  changeSetNotFound,
  changeSetVersionConflict,
  EDITABLE_STATUSES,
  loadChangeSetView,
  toSummary,
  type ChangeSetSummaryView,
  type ChangeSetView,
} from './changeSetViews.js';
import type { ContentServiceContext } from './contentAccess.js';

/**
 * Change sets (developer-face plan §5): create, edit, add and remove entry items, discard, list. Schema drafts
 * are in changeSetDrafts.ts, review in changeSetReview.ts, shipping in publishing/changeSetShip.ts.
 * Routes guard with `changes.manage`; entry items need update permission on their model when added and
 * publish permission when the set ships, shipping needs `changes.ship`, schema drafts need schema permission.
 */
export type ChangeSetServiceContext = ContentServiceContext & { ports: SchemaContentPorts };

const DEFAULT_STATUSES: readonly ChangeSetStatus[] = ['open', 'scheduled', 'shipping', 'shipped', 'failed'];
const ALL_STATUSES: ReadonlySet<string> = new Set([...DEFAULT_STATUSES, 'discarded']);

export const auditFields = (context: ContentServiceContext) => ({
  actor: context.actor,
  site: context.site,
  ...(context.requestId ? { requestId: context.requestId } : {}),
  ...(context.ip ? { ip: context.ip } : {}),
});

/** Records a change-set audit row (the set's timeline is read from these). */
export const auditChangeSet = (
  trx: Transaction<DB>,
  context: ContentServiceContext,
  id: string,
  action: string,
  metadata: Record<string, unknown> = {},
  outcome: 'success' | 'failure' = 'success',
) =>
  recordAudit(trx, {
    ...auditFields(context),
    action,
    target: { type: 'change_set', id },
    metadata,
    outcome,
  });

/** Locks the set (on the context's site: another site's set is not found) and checks its items can still change. */
export const lockEditable = async (trx: Transaction<DB>, context: ContentServiceContext, id: string) => {
  const row = await changeSetsRepository.lockOnSite(context.site.id, id, trx);
  if (!row) {
    throw changeSetNotFound(id);
  }
  if (!EDITABLE_STATUSES.has(row.status)) {
    throw changeSetLocked(row.status);
  }
  return row;
};

/** Bumps the set's version (any item or draft change counts as a change to the set). */
export const touchChangeSet = (trx: Transaction<DB>, id: string) =>
  changeSetsRepository.update(id, {}, new Date(), trx);

export const getChangeSet = (context: ContentServiceContext, id: string): Promise<ChangeSetView> =>
  loadChangeSetView(context, id);

const parseStatuses = (raw: string | undefined): ChangeSetStatus[] => {
  if (!raw) {
    return [...DEFAULT_STATUSES];
  }
  const statuses = raw.split(',').filter((value) => value !== '');
  const unknown = statuses.find((status) => !ALL_STATUSES.has(status));
  if (unknown) {
    throw new AppError(400, 'INVALID_STATUS', `Unknown change set status "${unknown}"`);
  }
  return statuses as ChangeSetStatus[];
};

const APPROVAL_FILTER: ReadonlySet<string> = new Set(['none', 'requested', 'approved', 'changes_requested']);

/** `approval=requested,approved`: the approval states a list keeps (plan approval). */
const parseApprovalStatuses = (raw: string): ApprovalStatus[] => {
  const statuses = raw.split(',').filter((value) => value !== '');
  const unknown = statuses.find((status) => !APPROVAL_FILTER.has(status));
  if (unknown) {
    throw new AppError(400, 'INVALID_APPROVAL', `Unknown approval state "${unknown}"`);
  }
  return statuses as ApprovalStatus[];
};

type ListCursor = { createdAt: string; id: string };

const decodeCursor = (cursor: string | undefined): { createdAt: Date; id: string } | undefined => {
  if (!cursor) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as ListCursor;
    return { createdAt: new Date(parsed.createdAt), id: parsed.id };
  } catch {
    throw new AppError(400, 'INVALID_CURSOR', 'The cursor is not valid');
  }
};

const encodeCursor = (row: { created_at: Date; id: string }) =>
  Buffer.from(JSON.stringify({ createdAt: row.created_at.toISOString(), id: row.id })).toString('base64url');

export const listChangeSets = async (
  context: ContentServiceContext,
  query: {
    status?: string | undefined;
    approval?: string | undefined;
    awaitingMe?: boolean | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  },
): Promise<{ items: ChangeSetSummaryView[]; nextCursor: string | null }> => {
  const limit = query.limit ?? 50;
  const after = decodeCursor(query.cursor);
  const filter = {
    siteId: context.site.id,
    statuses: parseStatuses(query.status),
    ...(query.approval ? { approvalStatuses: parseApprovalStatuses(query.approval) } : {}),
  };
  const toItems = (
    rows: readonly changeSetsRepository.ChangeSetListRow[],
    names: ReadonlyMap<string, string>,
    approvals: ReadonlyMap<string, ChangeSetApprovalSummaryView>,
  ) =>
    rows.map((row) =>
      toSummary(
        row,
        { entries: Number(row.entry_items ?? 0), schema: Number(row.schema_items ?? 0) },
        names,
        approvals.get(row.id) as ChangeSetApprovalSummaryView,
      ),
    );
  if (query.awaitingMe) {
    if (filter.approvalStatuses && !filter.approvalStatuses.includes('requested')) {
      return { items: [], nextCursor: null };
    }
    const page = await listAwaitingMe(context, filter, limit, after);
    return {
      items: toItems(page.rows, page.names, page.approvals),
      nextCursor: page.continueAfter ? encodeCursor(page.continueAfter) : null,
    };
  }
  const rows = await changeSetsRepository.list(
    { ...filter, limit: limit + 1, ...(after ? { after } : {}) },
    context.db,
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const names = await actorNamesFor(context.db, page);
  const approvals = await loadApprovalSummaries(context, page, names);
  return {
    items: toItems(page, names, approvals),
    nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
  };
};

export type NewChangeSetInput = {
  title: string;
  description?: string | undefined;
  source?: 'manual' | 'builder' | 'assist' | undefined;
};

/** Inserts a set and its `change_set.create` audit row inside a transaction the caller holds. */
export const insertChangeSet = async (
  trx: Transaction<DB>,
  context: ContentServiceContext,
  input: NewChangeSetInput,
) => {
  const inserted = await changeSetsRepository.insert(
    {
      site_id: context.site.id,
      title: input.title.trim(),
      description: input.description ?? '',
      source: input.source ?? 'manual',
      created_by: adminIdOf(context.actor),
      created_by_token: tokenIdOf(context.actor),
    },
    trx,
  );
  await auditChangeSet(trx, context, inserted.id, 'change_set.create', { title: inserted.title });
  return inserted;
};

export const createChangeSet = async (
  context: ContentServiceContext,
  input: NewChangeSetInput,
): Promise<ChangeSetView> => {
  const row = await context.db.transaction().execute((trx) => insertChangeSet(trx, context, input));
  return getChangeSet(context, row.id);
};

/** A set deploys through a connection of its own site. */
const assertConnection = async (context: ContentServiceContext, connectionId: string | null | undefined) => {
  if (
    connectionId &&
    !(await deploymentConnectionsRepository.findOnSite(context.site.id, connectionId, context.db))
  ) {
    throw new AppError(404, 'DEPLOYMENT_CONNECTION_NOT_FOUND', `No deployment connection ${connectionId}`);
  }
};

export const updateChangeSet = async (
  context: ContentServiceContext,
  id: string,
  input: {
    title?: string | undefined;
    description?: string | undefined;
    deploymentConnectionId?: string | null | undefined;
    expectedVersion: number;
  },
): Promise<ChangeSetView> => {
  await assertConnection(context, input.deploymentConnectionId);
  await context.db.transaction().execute(async (trx) => {
    const current = await lockEditable(trx, context, id);
    const updated = await changeSetsRepository.update(
      id,
      {
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.deploymentConnectionId !== undefined
          ? { deployment_connection_id: input.deploymentConnectionId }
          : {}),
      },
      new Date(),
      trx,
      input.expectedVersion,
    );
    if (!updated) {
      throw changeSetVersionConflict(input.expectedVersion, current.version);
    }
    await auditChangeSet(trx, context, id, 'change_set.update', {
      title: updated.title,
      deploymentConnectionId: updated.deployment_connection_id,
    });
  });
  return getChangeSet(context, id);
};

/**
 * Keeps the set as history and deletes its drafts; a scheduled set's job finds it discarded and stops. A set
 * pulled from an environment gives its promotion key up (the upstream set can be pulled again) and its staged
 * media files are purged. Its items that would have created their entry at ship created nothing.
 */
export const discardChangeSet = async (
  context: ContentServiceContext,
  id: string,
): Promise<ChangeSetView> => {
  await context.db.transaction().execute(async (trx) => {
    const row = await lockEditable(trx, context, id);
    await changeSetsRepository.update(
      id,
      { status: 'discarded', schedule_job_id: null, scheduled_for: null },
      new Date(),
      trx,
    );
    await schemaDraftsRepository.deleteForSet(id, trx);
    if (row.promotion_key !== null) {
      await changeSetsRepository.clearPromotionKey(id, trx);
    }
    // The media files it brought were never asset rows: they are purged.
    await discardStagedMedia(trx, row);
    await writeOutboxEvent(trx, {
      type: CHANGE_SET_EVENTS.discarded,
      aggregateType: 'change_set',
      aggregateId: id,
      payload: { changeSetId: id, title: row.title },
      siteId: context.site.id,
    });
    await auditChangeSet(trx, context, id, 'change_set.discard', { title: row.title });
  });
  return getChangeSet(context, id);
};

/**
 * Adds an (entry, locale) publication. Proposing needs `update` on the model; the ship checks `publish`
 * (and `changes.ship`) for whoever ships it.
 */
export const addEntryItem = async (
  context: ContentServiceContext,
  id: string,
  input: PublicationTargetInput,
): Promise<ChangeSetView> => {
  const target = await resolvePublicationTarget(context, input, 'update');
  await context.db.transaction().execute(async (trx) => {
    await lockEditable(trx, context, id);
    if ((await addEntryItemInTransaction(trx, context, id, target)) === 'exists') {
      throw new AppError(
        409,
        'CHANGE_SET_ITEM_EXISTS',
        'This entry and locale are already in the change set',
        {
          entryId: target.entryId,
          locale: target.locale,
        },
      );
    }
  });
  return getChangeSet(context, id);
};

/**
 * The body of `addEntryItem` inside a transaction the caller holds, with the set already locked
 * (`lockEditable`): the item, its reviewed draft version, the set's version and the audit row. `exists` when the
 * set already holds that entry and locale (nothing is written then).
 */
export const addEntryItemInTransaction = async (
  trx: Transaction<DB>,
  context: ContentServiceContext,
  id: string,
  target: PublicationTarget,
): Promise<'added' | 'exists'> => {
  const inserted = await changeSetItemsRepository
    .insertEntryItem(
      {
        changeSetId: id,
        entryId: target.entryId,
        modelId: target.model.definition.id,
        locale: target.locale,
        action: target.action,
      },
      trx,
    )
    .catch((error: unknown) => {
      // The entry is on another site than the set (the composite key refuses it): it does not exist here.
      if (isForeignKeyViolation(error, 'change_set_items_entry_site_fk')) {
        throw entryNotFound(target.entryId);
      }
      throw error;
    });
  if (!inserted) {
    return 'exists';
  }
  await changeSetItemsRepository.recordReviewedDraftVersions(id, trx, inserted.id);
  await touchChangeSet(trx, id);
  await auditChangeSet(trx, context, id, 'change_set.item_add', {
    itemId: inserted.id,
    entryId: target.entryId,
    modelKey: target.model.definition.apiKey,
    locale: target.locale,
    action: target.action,
  });
  return 'added';
};

/** Removes an item; a schema item takes its draft with it. */
export const removeItem = async (
  context: ContentServiceContext,
  id: string,
  itemId: string,
): Promise<ChangeSetView> => {
  await context.db.transaction().execute(async (trx) => {
    await lockEditable(trx, context, id);
    const removed = await changeSetItemsRepository.deleteItem(id, itemId, trx);
    if (!removed) {
      throw new AppError(404, 'CHANGE_SET_ITEM_NOT_FOUND', `No item ${itemId} in this change set`);
    }
    if (removed.schema_draft_id) {
      await schemaDraftsRepository.deleteById(removed.schema_draft_id, trx);
    }
    await touchChangeSet(trx, id);
    await auditChangeSet(trx, context, id, 'change_set.item_remove', {
      itemId,
      kind: removed.kind,
      entryId: removed.entry_id,
      locale: removed.locale,
    });
  });
  return getChangeSet(context, id);
};
