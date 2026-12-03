import { normalizeDefinition, type ComponentDefinition, type ModelDefinition } from '@shapio/schema';
import { describe, expect, it } from 'vitest';
import type { ContentData } from '../../db/contentData.js';
import type { ContentModel } from '../model.js';
import { dropUnknownKeys } from './items.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

const link = normalizeDefinition({
  id: uuid(1),
  kind: 'component',
  apiKey: 'link',
  label: 'Link',
  fields: [{ id: uuid(11), apiKey: 'url', label: 'URL', type: 'string' }],
}) as ComponentDefinition;
const page = normalizeDefinition({
  id: uuid(2),
  kind: 'collection',
  apiKey: 'page',
  label: 'Page',
  fields: [
    { id: uuid(21), apiKey: 'title', label: 'Title', type: 'string' },
    {
      id: uuid(22),
      apiKey: 'links',
      label: 'Links',
      type: 'component',
      settings: { component: uuid(1), repeatable: true },
    },
    {
      id: uuid(23),
      apiKey: 'blocks',
      label: 'Blocks',
      type: 'dynamiczone',
      settings: { components: [uuid(1)] },
    },
  ],
}) as ModelDefinition;
const model = {
  definition: page,
  components: new Map([[uuid(1), { definition: link, version: 1 }]]),
} as unknown as ContentModel;

describe('pulled data from a hostile upstream', () => {
  it('loses every key the model does not have, at the top and inside components and zones', () => {
    const smuggled = {
      [uuid(21)]: 'Hello',
      [uuid(99)]: 'a value for a field this model does not have',
      __proto_like: { nested: true },
      [uuid(22)]: [{ __id: 'a1', [uuid(11)]: 'https://example.com', extra: 'x' }],
      [uuid(23)]: [{ __id: 'b1', __component: uuid(1), [uuid(11)]: 'https://example.org', [uuid(98)]: 'y' }],
    } as unknown as ContentData;
    expect(dropUnknownKeys(model, smuggled)).toEqual({
      [uuid(21)]: 'Hello',
      [uuid(22)]: [{ __id: 'a1', [uuid(11)]: 'https://example.com' }],
      [uuid(23)]: [{ __id: 'b1', __component: uuid(1), [uuid(11)]: 'https://example.org' }],
    });
  });
});
