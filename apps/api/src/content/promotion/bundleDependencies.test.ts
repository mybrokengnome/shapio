import { normalizeDefinition, type SchemaDefinition } from '@shapio/schema';
import { describe, expect, it } from 'vitest';
import { buildSnapshot, type ActiveDefinition } from '../../schema/snapshot.js';
import { dependencyClosure, dependencyRecords } from './bundleDependencies.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const active = (definition: SchemaDefinition, siteId: string | null = null): ActiveDefinition => ({
  definition,
  version: 1,
  revisionId: uuid(99),
  hash: 'stored',
  activatedAt: new Date(0),
  siteId,
});
const text = (n: number, apiKey = 'title') => ({
  id: uuid(n),
  apiKey,
  label: apiKey,
  type: 'string' as const,
});

const seo = normalizeDefinition({
  id: uuid(1),
  kind: 'component',
  apiKey: 'seo',
  label: 'SEO',
  fields: [text(11)],
});
const link = normalizeDefinition({
  id: uuid(2),
  kind: 'component',
  apiKey: 'link',
  label: 'Link',
  fields: [
    text(21),
    { id: uuid(22), apiKey: 'seo', label: 'SEO', type: 'component', settings: { component: uuid(1) } },
  ],
});
const quote = normalizeDefinition({
  id: uuid(3),
  kind: 'component',
  apiKey: 'quote',
  label: 'Quote',
  fields: [text(31)],
});
const featurable = normalizeDefinition({
  id: uuid(4),
  kind: 'interface',
  apiKey: 'featurable',
  label: 'Featurable',
  fields: [text(41)],
});
const author = normalizeDefinition({
  id: uuid(5),
  kind: 'collection',
  apiKey: 'author',
  label: 'Author',
  fields: [text(51)],
});
const post = normalizeDefinition({
  id: uuid(6),
  kind: 'collection',
  apiKey: 'post',
  label: 'Post',
  implements: [uuid(4)],
  fields: [
    text(61),
    {
      id: uuid(62),
      apiKey: 'links',
      label: 'Links',
      type: 'component',
      settings: { component: uuid(2), repeatable: true },
    },
    {
      id: uuid(63),
      apiKey: 'blocks',
      label: 'Blocks',
      type: 'dynamiczone',
      settings: { components: [uuid(3)] },
    },
    {
      id: uuid(64),
      apiKey: 'author',
      label: 'Author',
      type: 'relation',
      settings: { target: uuid(5), many: false },
    },
  ],
});
const guide = normalizeDefinition({
  id: uuid(7),
  kind: 'collection',
  apiKey: 'guide',
  label: 'Guide',
  extends: uuid(6),
  fields: [],
});
const unrelated = normalizeDefinition({
  id: uuid(8),
  kind: 'collection',
  apiKey: 'unrelated',
  label: 'Unrelated',
  fields: [text(81)],
});

const view = buildSnapshot(
  3,
  [seo, link, quote, featurable, author, post, guide, unrelated].map((definition) =>
    active(definition, definition.id === uuid(1) ? null : uuid(500)),
  ),
  [{ code: 'en', name: 'English', isDefault: true, fallback: null }] as never,
  uuid(500),
);

describe('the definitions a bundle carries for its entries', () => {
  it('walks the family, interfaces, components (nested), dynamic zones and relation targets', () => {
    const ids = dependencyClosure(view, [uuid(7)]).map((entry) => entry.definition.id);
    expect(new Set(ids)).toEqual(new Set([uuid(7), uuid(6), uuid(4), uuid(2), uuid(1), uuid(3), uuid(5)]));
    expect(ids).not.toContain(uuid(8));
  });

  it('marks each record as a dependency, keeps its scope, and leaves out what the set itself carries', () => {
    const records = dependencyRecords(view, [uuid(6)], new Set([uuid(2)]));
    const ids = records.map((record) => record.id);
    expect(ids).not.toContain(uuid(2));
    // The link component is carried by the set; the component it uses is still a dependency.
    expect(ids).toContain(uuid(1));
    expect(records.every((record) => record.dependency === true && record.beforeHash === null)).toBe(true);
    expect(records.find((record) => record.id === uuid(1))?.scope).toBe('network');
    expect(records.find((record) => record.id === uuid(6))?.scope).toBe('site');
  });
});
