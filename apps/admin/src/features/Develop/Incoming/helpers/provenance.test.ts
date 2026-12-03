import type { ReviewEntryItem } from '@shapio/client';
import { describe, expect, it } from 'vitest';
import { ARRIVED_FROM, FROM_DEV } from '@/test/promotionFixtures';
import { chainOf, directUpstreamOf, hasEntryPage, hopPlace, isPulledItem } from './provenance';

const item = (fields: Partial<ReviewEntryItem>) =>
  ({ pulled: false, newEntry: false, overwrites: false, ...fields }) as ReviewEntryItem;

describe('provenance', () => {
  it('finds the direct upstream: the last hop, else the origin, and lists the chain from the origin', () => {
    expect(directUpstreamOf(ARRIVED_FROM)).toMatchObject({ environmentName: 'Staging', shippedSeq: 121 });
    expect(chainOf(ARRIVED_FROM).map(hopPlace)).toEqual(['dev.example.com', 'Staging']);
    expect(directUpstreamOf(FROM_DEV)).toBe(FROM_DEV.origin);
  });

  it('marks pulled items', () => {
    expect(isPulledItem(item({ pulled: true }))).toBe(true);
    expect(isPulledItem(item({}))).toBe(false);
  });

  it('links an entry unless a pull brings it new (until the set ships)', () => {
    expect(hasEntryPage(item({ pulled: true, newEntry: true }))).toBe(false);
    expect(hasEntryPage(item({ pulled: true }))).toBe(true);
  });
});
