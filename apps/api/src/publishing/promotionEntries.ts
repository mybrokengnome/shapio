import type { Transaction } from 'kysely';
import { PROMOTION_ERRORS } from '../constants/promotion.js';
import { resolveModelById } from '../content/model.js';
import { readPromotionItem } from '../content/promotion/format.js';
import { createsEntryAtShip } from '../content/promotion/items.js';
import { isUniqueViolation } from '../db/sql/errors.js';
import type { DB } from '../db/types.js';
import { AppError } from '../helpers/appError.js';
import * as changeSetItemsRepository from '../repositories/changeSetItems.js';
import type { ChangeSetItemRow } from '../repositories/changeSetItems.js';
import * as entriesRepository from '../repositories/entries.js';
import type { ChangeSetServiceContext } from '../services/changeSets.js';
import { adminIdOf } from './principals.js';
import { PublicationItemError } from './publicationBatch.js';

/**
 * The entries a pulled change set creates (plan promotion §5): an entry that did not exist on this instance
 * when the set was pulled gets its row when the set ships, after the schema step (so a model the same set
 * creates exists by then) and before the items publish. Its guard: the ID must not exist on this instance, in
 * any workspace; otherwise the ship is refused (409, the set stays open) without saying where the ID is used.
 * The entry gets this instance's creation time, and its items their `entry_id`.
 */
type NewEntry = { entryId: string; modelId: string; itemIds: string[] };

/** 409: an entry the set would create exists here already (another set or workspace took the ID meanwhile). */
const entryExists = (itemId: string, entryId: string) =>
  new PublicationItemError(
    itemId,
    new AppError(
      409,
      PROMOTION_ERRORS.targetMoved,
      `Entry ${entryId} already exists on this instance, so the change set cannot create it`,
      { items: [{ itemId, entryId }] },
    ),
  );

const newEntriesOf = (items: readonly ChangeSetItemRow[]): NewEntry[] => {
  const byEntry = new Map<string, NewEntry>();
  for (const item of items.filter(createsEntryAtShip)) {
    const entryId = readPromotionItem(item.promotion).newEntryId;
    if (!entryId) {
      throw new PublicationItemError(
        item.id,
        new AppError(500, 'PROMOTION_ITEM_INVALID', `Item ${item.id} names no entry`),
      );
    }
    const known = byEntry.get(entryId);
    if (known) {
      known.itemIds.push(item.id);
    } else {
      byEntry.set(entryId, { entryId, modelId: item.model_id ?? '', itemIds: [item.id] });
    }
  }
  return [...byEntry.values()];
};

/**
 * The shipper must be allowed to create entries of each model the set creates entries of (security review L5),
 * as an editor creating them by hand would; publishing them is checked by the publication batch, as for any set.
 */
const assertCanCreate = async (
  context: Pick<ChangeSetServiceContext, 'actor' | 'permissions'>,
  trx: Transaction<DB>,
  created: readonly NewEntry[],
) => {
  for (const modelId of new Set(created.map((entry) => entry.modelId))) {
    const policy = await context.permissions.evaluate(context.actor, { action: 'create', modelId }, trx);
    if (!policy.allowed) {
      const entry = created.find((candidate) => candidate.modelId === modelId);
      throw new PublicationItemError(
        entry?.itemIds[0] ?? '',
        new AppError(
          403,
          'FORBIDDEN',
          `Shipping this change set creates entries; your role does not allow creating entries of this model`,
          { modelId },
        ),
      );
    }
  }
};

/**
 * Creates the entries the set's pulled items name but this instance does not have, inside the ship's
 * transaction, and returns the items with their `entry_id` filled in (the others unchanged). `snapshot` is the
 * workspace's view of the schema the ship just activated.
 */
export const createPulledEntries = async (
  context: Pick<ChangeSetServiceContext, 'site' | 'actor' | 'snapshot' | 'permissions'>,
  trx: Transaction<DB>,
  entryItems: readonly ChangeSetItemRow[],
): Promise<ChangeSetItemRow[]> => {
  const created = newEntriesOf(entryItems);
  if (created.length === 0) {
    return [...entryItems];
  }
  const modelless = created.find((entry) => !resolveModelById(context.snapshot, entry.modelId));
  if (modelless) {
    throw new PublicationItemError(
      modelless.itemIds[0] ?? '',
      new AppError(
        409,
        PROMOTION_ERRORS.targetMoved,
        `The model of entry ${modelless.entryId} is not in this workspace any more`,
        { items: [{ itemId: modelless.itemIds[0] ?? '', entryId: modelless.entryId }] },
      ),
    );
  }
  await assertCanCreate(context, trx, created);
  const taken = await entriesRepository.findByIds(
    created.map((entry) => entry.entryId),
    trx,
  );
  const clash = created.find((entry) => taken.some((row) => row.id === entry.entryId));
  if (clash) {
    throw entryExists(clash.itemIds[0] ?? '', clash.entryId);
  }
  const filled = new Map<string, string>();
  for (const entry of created) {
    await entriesRepository
      .insert(
        {
          id: entry.entryId,
          siteId: context.site.id,
          modelId: entry.modelId,
          rootModelId: context.snapshot.rootOf(entry.modelId),
          ownerAppUserId: null,
          createdByAdminId: adminIdOf(context.actor),
        },
        trx,
      )
      .catch((error: unknown) => {
        throw isUniqueViolation(error) ? entryExists(entry.itemIds[0] ?? '', entry.entryId) : error;
      });
    await changeSetItemsRepository.fillEntryId(entry.itemIds, entry.entryId, trx);
    entry.itemIds.forEach((itemId) => filled.set(itemId, entry.entryId));
  }
  return entryItems.map((item) => {
    const entryId = filled.get(item.id);
    return entryId ? { ...item, entry_id: entryId } : item;
  });
};
