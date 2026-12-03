import type { PromotedFrom, PromotionHop, ReviewEntryItem } from '@shapio/client';

/**
 * The instance a set was pulled from directly: the last hop it passed through, else its origin (as the pull
 * records it, `content/promotion/pull.ts` `provenanceOf`).
 */
export const directUpstreamOf = (promotedFrom: PromotedFrom): PromotionHop =>
  promotedFrom.via.at(-1) ?? promotedFrom.origin;

/** Every instance the set passed through, origin first. */
export const chainOf = (promotedFrom: PromotedFrom): PromotionHop[] => [
  promotedFrom.origin,
  ...promotedFrom.via,
];

/** A hop's place in words: the environment it was pulled through, else its host. */
export const hopPlace = (hop: Pick<PromotionHop, 'environmentName' | 'url'>) => {
  if (hop.environmentName) {
    return hop.environmentName;
  }
  try {
    return new URL(hop.url).host;
  } catch {
    return hop.url;
  }
};

/** The item came with a pulled set: it publishes the data it carries, not a draft. */
export const isPulledItem = (item: Pick<ReviewEntryItem, 'pulled'>) => item.pulled;

/**
 * Whether the item's entry has a page to open. A pulled item for an entry new to this workspace (`newEntry`)
 * has no entry here until its set ships (the flag clears then): the card shows the item's own data, no link.
 */
export const hasEntryPage = (item: Pick<ReviewEntryItem, 'newEntry'>) => !item.newEntry;
