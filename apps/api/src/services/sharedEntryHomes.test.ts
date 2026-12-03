import { describe, expect, it } from 'vitest';
import { liveHomes } from '../content/homes.js';
import type { SchemaById } from '../schema/snapshot.js';
import { homesFor } from './sharedEntryHomes.js';

const HOME = 'home-site';
const READER = 'reader-site';
const AUTHOR = 'author-model';
const AUTHOR_KIND = 'author-kind-model';

/** The two members of a view `liveHomes` reads: the homed models and their homes. */
const viewOf = (homes: Record<string, string>): SchemaById =>
  ({
    homedModelIds: new Set(Object.keys(homes)),
    homeOf: (modelId: string) => homes[modelId] ?? null,
  }) as unknown as SchemaById;

describe('homesFor', () => {
  const view = viewOf({ [AUTHOR]: HOME, [AUTHOR_KIND]: HOME });

  it('is what homesFor answers for a live read of drafts or published heads, without a query', async () => {
    const input = { db: undefined as never, snapshot: view, siteId: READER };
    expect(await homesFor(input, { kind: 'heads', state: 'draft' })).toBe(liveHomes(view, READER));
    expect(await homesFor(input, { kind: 'heads', state: 'published' })).toBe(liveHomes(view, READER));
  });
});
