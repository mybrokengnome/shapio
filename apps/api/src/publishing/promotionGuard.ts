import type { Transaction } from 'kysely';
import { PROMOTION_ERRORS } from '../constants/promotion.js';
import type { PromotionItem } from '../content/promotion/format.js';
import { promotionContentHash, promotionStateHash, type HashModel } from '../content/promotion/hash.js';
import type { ContentData } from '../db/contentData.js';
import type { DB } from '../db/types.js';
import { AppError } from '../helpers/appError.js';
import type { HeadRecord } from '../repositories/entryHeads.js';
import * as publicationsRepository from '../repositories/publications.js';

/**
 * The ship-time rules of a pulled change set's items (plan promotion §5): the guard that refuses a ship when
 * this instance's state is not the one the pull expected, and whether an entry's draft follows what the item
 * publishes. Content is compared by `promotionContentHash`, which ignores item IDs: they never match across
 * instances.
 */

/** One promotion item as the guard sees it: what it expects, and this instance's state before the ship. */
export type GuardTarget = {
  ref: string;
  entryId: string;
  locale: string;
  promotion: PromotionItem;
  /** The content published here before this ship, or null when nothing was. */
  current: Readonly<ContentData> | null;
  /** The model `current` was stored under. */
  model: HashModel;
};

/**
 * One item whose expected state is not this instance's. Never a content hash (security review N3): the
 * hashes cover fields a reader may not read, so a hash in an error, log, audit row or webhook would let anyone
 * who sees it test guesses of those fields offline.
 */
export type GuardFailure = { itemId: string; entryId: string; locale: string };

/** The state the ship expects: the one the dry run saw when an overwrite was chosen, else the upstream's. */
export const expectedStateHash = (promotion: PromotionItem): string | null =>
  promotion.overwrite ? promotion.overwrite.targetHash : promotion.expectedHash;

/** Every item whose expected state is not this instance's, in the order given. */
export const findGuardFailures = (targets: readonly GuardTarget[]): GuardFailure[] =>
  targets.flatMap((target) => {
    const expectedHash = expectedStateHash(target.promotion);
    const currentHash = promotionStateHash(target.current, target.model);
    return expectedHash === currentHash
      ? []
      : [{ itemId: target.ref, entryId: target.entryId, locale: target.locale }];
  });

/**
 * 409: the content here changed since the set was pulled (or since the dry run chose to overwrite it). `shown`
 * are the failures on entries the shipper may read in full; the others are only counted (`hidden`).
 */
export const promotionTargetMoved = (shown: readonly GuardFailure[], hidden: number) => {
  const total = shown.length + hidden;
  const [only] = shown;
  return new AppError(
    409,
    PROMOTION_ERRORS.targetMoved,
    total === 1 && only
      ? `Entry ${only.entryId} (${only.locale}) changed on this workspace since the change set was pulled`
      : `${total} ${total === 1 ? 'entry' : 'entries'} changed on this workspace since the change set was pulled`,
    { items: shown, hidden },
  );
};

/** Past any publication number: the log rows live "now" are the open ones. */
const OPEN_NOW = Number.MAX_SAFE_INTEGER;

/**
 * This instance's published content of each (entry, locale) before the ship's transaction, read from the
 * publication log (the heads may already hold what this transaction's schema activation converted them to).
 * When the activation took the transaction's publication number (`activatedSeq`) it closed the rows it
 * converted at that number, so the state before is the one live at the number before; otherwise it is the
 * rows still open. Keyed `entryId:locale`.
 */
export const loadPreShipState = async (
  trx: Transaction<DB>,
  input: { siteId: string; entryIds: readonly string[]; activatedSeq: number | undefined },
): Promise<Map<string, Readonly<ContentData>>> => {
  const live = await publicationsRepository.findRevisionsLiveAt(
    input.siteId,
    input.entryIds,
    input.activatedSeq === undefined ? OPEN_NOW : input.activatedSeq - 1,
    trx,
  );
  return new Map(live.map((row) => [`${row.entry_id}:${row.locale}`, row.data]));
};

/**
 * Whether a locale's draft follows what a pulled item publishes (plan promotion §5.3): a locale with no draft
 * (an entry the pull created) always does; otherwise the draft must not be autosaved and must hold the content
 * that was published before the ship (item IDs aside). A draft holding anything else is kept (`draftKept`).
 * `draft` and `published` are read in the same transaction, under the same model.
 */
export const draftFollows = (
  draft: Pick<HeadRecord, 'data' | 'autosaved_at'> | undefined,
  published: Pick<HeadRecord, 'data'> | undefined,
  model: HashModel,
): boolean => {
  if (!draft) {
    return true;
  }
  if (draft.autosaved_at || !published) {
    return false;
  }
  return promotionContentHash(draft.data, model) === promotionContentHash(published.data, model);
};
