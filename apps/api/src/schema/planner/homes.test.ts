import type { SchemaDefinition } from '@shapio/schema';
import { describe, expect, it } from 'vitest';
import type { ScopedDefinition } from '../scopedValidation.js';
import { effectiveHomesOf, homeChangesOf, homesTouchedBy } from './homes.js';

const H1 = 'home-1';
const H2 = 'home-2';

const model = (id: string, parent?: string): SchemaDefinition =>
  ({
    id,
    kind: 'collection',
    apiKey: id,
    label: id,
    fields: [],
    ...(parent ? { extends: parent } : {}),
  }) as unknown as SchemaDefinition;

const scoped = (definition: SchemaDefinition, homeSiteId: string | null = null): ScopedDefinition => ({
  definition,
  siteId: null,
  homeSiteId,
});

/** Where a model's entries live: its family root's home (plan shared-content, D1). */
describe('home changes', () => {
  const root1 = scoped(model('root1'), H1);
  const root2 = scoped(model('root2'), H2);
  const plain = scoped(model('plain'));

  it('resolves a kind through its root', () => {
    expect(effectiveHomesOf([root1, scoped(model('kind', 'root1')), plain])).toEqual(
      new Map([
        ['root1', H1],
        ['kind', H1],
        ['plain', null],
      ]),
    );
  });

  it('finds a kind moving into, out of, and between homed families', () => {
    const before = [
      root1,
      root2,
      plain,
      scoped(model('a')),
      scoped(model('b', 'root1')),
      scoped(model('c', 'root1')),
    ];
    const after = [
      root1,
      root2,
      plain,
      scoped(model('a', 'root1')),
      scoped(model('b')),
      scoped(model('c', 'root2')),
    ];
    expect(homeChangesOf(before, after, () => false)).toEqual([
      { modelId: 'a', from: null, to: H1 },
      { modelId: 'b', from: H1, to: null },
      { modelId: 'c', from: H1, to: H2 },
    ]);
    expect(homesTouchedBy(homeChangesOf(before, after, () => false))).toEqual([H1, H2]);
  });

  it('follows a root whose home changes, with every kind and descendant', () => {
    const family = [scoped(model('kind', 'root1')), scoped(model('grandkind', 'kind'))];
    expect(homeChangesOf([root1, ...family], [scoped(model('root1'), H2), ...family], () => false)).toEqual([
      { modelId: 'root1', from: H1, to: H2 },
      { modelId: 'kind', from: H1, to: H2 },
      { modelId: 'grandkind', from: H1, to: H2 },
    ]);
  });

  it('leaves out a new model, and counts a deleted homed one as leaving', () => {
    const kind = scoped(model('kind', 'root1'));
    expect(homeChangesOf([root1], [root1, kind], (id) => id === 'kind')).toEqual([]);
    expect(homeChangesOf([root1, kind], [root1], () => false)).toEqual([
      { modelId: 'kind', from: H1, to: null },
    ]);
  });

  it('ignores a change that keeps every home', () => {
    expect(homeChangesOf([root1, plain], [root1, scoped(model('plain'))], () => false)).toEqual([]);
  });
});
