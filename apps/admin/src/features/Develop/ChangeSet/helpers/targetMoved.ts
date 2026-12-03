import type { PromotionTargetMovedDetails } from '@shapio/client';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const isMovedItem = (value: unknown): value is PromotionTargetMovedDetails['items'][number] =>
  isRecord(value) &&
  typeof value.itemId === 'string' &&
  typeof value.entryId === 'string' &&
  typeof value.locale === 'string';

/**
 * The entry locales a ship refused with PROMOTION_TARGET_MOVED names (`details`): those the shipper may read,
 * and how many others moved. Anything malformed reads as nothing named.
 */
export const targetMovedOf = (details: unknown): PromotionTargetMovedDetails => {
  if (!isRecord(details)) {
    return { items: [], hidden: 0 };
  }
  const items = Array.isArray(details.items) ? details.items.filter(isMovedItem) : [];
  const hidden = typeof details.hidden === 'number' && details.hidden > 0 ? details.hidden : 0;
  return { items, hidden };
};
