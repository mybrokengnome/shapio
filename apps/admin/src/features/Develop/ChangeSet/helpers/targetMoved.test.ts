import { describe, expect, it } from 'vitest';
import { targetMovedOf } from './targetMoved';

describe('target moved details', () => {
  it('keeps the named entry locales and the count of hidden ones', () => {
    const item = { itemId: 'i1', entryId: 'e1', locale: 'en' };
    expect(targetMovedOf({ items: [item, { itemId: 3 }], hidden: 2 })).toEqual({ items: [item], hidden: 2 });
  });

  it('reads anything malformed as nothing named', () => {
    expect(targetMovedOf(undefined)).toEqual({ items: [], hidden: 0 });
    expect(targetMovedOf({ items: 'x', hidden: -1 })).toEqual({ items: [], hidden: 0 });
  });
});
