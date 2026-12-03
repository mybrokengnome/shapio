import { describe, expect, it } from 'vitest';
import type { SchemaById } from '../schema/snapshot.js';
import {
  homedElsewhere,
  homeElsewhere,
  liveHomes,
  readSiteOf,
  readsElsewhere,
  rowPrincipalOf,
} from './homes.js';

const HOME = 'home-site';
const READER = 'reader-site';
const AUTHOR = 'author-model';
const AUTHOR_KIND = 'author-kind-model';
const POST = 'post-model';

/** The two members of a view `liveHomes` reads: the homed models and their homes. */
const viewOf = (homes: Record<string, string>): SchemaById =>
  ({
    homedModelIds: new Set(Object.keys(homes)),
    homeOf: (modelId: string) => homes[modelId] ?? null,
  }) as unknown as SchemaById;

describe('liveHomes', () => {
  const view = viewOf({ [AUTHOR]: HOME, [AUTHOR_KIND]: HOME });

  it("reads a homed type (every kind) from its home's published heads in another workspace", () => {
    const homes = liveHomes(view, READER);
    expect([...homes.keys()].sort()).toEqual([AUTHOR, AUTHOR_KIND].sort());
    expect(homes.get(AUTHOR)).toEqual({ siteId: HOME, source: { kind: 'heads', state: 'published' } });
    expect(homes.has(POST)).toBe(false);
    expect(readSiteOf(homes, READER, AUTHOR)).toBe(HOME);
    expect(readSiteOf(homes, READER, POST)).toBe(READER);
    expect(readsElsewhere(homes, AUTHOR)).toBe(true);
    expect(readsElsewhere(homes, POST)).toBe(false);
  });

  it('reads nothing from elsewhere in the home itself, or when nothing is homed', () => {
    expect(liveHomes(view, HOME).size).toBe(0);
    expect(liveHomes(viewOf({}), READER).size).toBe(0);
    expect(readsElsewhere(undefined, AUTHOR)).toBe(false);
  });

  it('is computed once per view and workspace', () => {
    expect(liveHomes(view, READER)).toBe(liveHomes(view, READER));
  });
});

describe('homedElsewhere', () => {
  const view = viewOf({ [AUTHOR]: HOME });

  it('names the home only from another workspace', () => {
    expect(homeElsewhere(view, READER, AUTHOR)).toBe(HOME);
    expect(homeElsewhere(view, HOME, AUTHOR)).toBeNull();
    expect(homeElsewhere(view, READER, POST)).toBeNull();
    expect(homedElsewhere(view, READER, AUTHOR)).toBe(true);
    expect(homedElsewhere(view, HOME, AUTHOR)).toBe(false);
  });
});

describe('rowPrincipalOf', () => {
  const homes = liveHomes(viewOf({ [AUTHOR]: HOME }), READER);
  const admin = { kind: 'admin', adminUserId: 'admin-1' } as never;

  it('owns nothing on rows read from another workspace, and is the caller on its own rows', () => {
    expect(rowPrincipalOf(admin, homes, AUTHOR)).toEqual({ kind: 'anonymous', siteId: null });
    expect(rowPrincipalOf(admin, homes, POST)).toBe(admin);
    expect(rowPrincipalOf(admin, undefined, AUTHOR)).toBe(admin);
  });
});
