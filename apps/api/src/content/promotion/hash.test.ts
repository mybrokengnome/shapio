import type { ComponentDefinition, FieldDefinition } from '@shapio/schema';
import { describe, expect, it } from 'vitest';
import {
  normalizeUpstreamUrl,
  promotionContentHash,
  promotionKeyOf,
  promotionStateHash,
  type HashModel,
} from './hash.js';

const field = (id: string, type: string, settings: Record<string, unknown> = {}) =>
  ({ id, apiKey: id, label: id, type, settings }) as unknown as FieldDefinition;

const link = {
  id: 'c-link',
  kind: 'component',
  fields: [field('text', 'string')],
} as unknown as ComponentDefinition;

const model = {
  definition: {
    fields: [
      field('title', 'string'),
      field('links', 'component', { component: 'c-link', repeatable: true }),
      field('zone', 'dynamiczone', { components: ['c-link'] }),
      field('extra', 'json'),
    ],
  },
  components: new Map([['c-link', { definition: link, version: 1 }]]),
} as unknown as HashModel;

const data = {
  title: 'Hello',
  links: [
    { __id: 'aaaaaaaaaaaa', text: 'one' },
    { __id: 'bbbbbbbbbbbb', text: 'two' },
  ],
  zone: [{ __component: 'c-link', __id: 'cccccccccccc', text: 'z' }],
  extra: { __id: 'mine' },
};

describe('promotionContentHash', () => {
  it('is sha256 text that ignores key order', () => {
    const hash = promotionContentHash(data, model);
    expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const reordered = { extra: data.extra, zone: data.zone, links: data.links, title: data.title };
    expect(promotionContentHash(reordered, model)).toBe(hash);
  });

  it('ignores the IDs of component instances, stored, derived elsewhere, or missing (legacy)', () => {
    const otherIds = {
      ...data,
      links: [
        { __id: 'xxxxxxxxxxxx', text: 'one' },
        { __id: 'yyyyyyyyyyyy', text: 'two' },
      ],
      zone: [{ __component: 'c-link', __id: 'zzzzzzzzzzzz', text: 'z' }],
    };
    const legacy = {
      ...data,
      links: [{ text: 'one' }, { text: 'two' }],
      zone: [{ __component: 'c-link', text: 'z' }],
    };
    expect(promotionContentHash(otherIds, model)).toBe(promotionContentHash(data, model));
    expect(promotionContentHash(legacy, model)).toBe(promotionContentHash(data, model));
  });

  it('counts content, item order, and a json field holding its own __id', () => {
    const base = promotionContentHash(data, model);
    expect(promotionContentHash({ ...data, title: 'Other' }, model)).not.toBe(base);
    expect(promotionContentHash({ ...data, links: [...data.links].reverse() }, model)).not.toBe(base);
    expect(promotionContentHash({ ...data, extra: { __id: 'theirs' } }, model)).not.toBe(base);
  });

  it('reads "nothing published" as null', () => {
    expect(promotionStateHash(null, model)).toBeNull();
    expect(promotionStateHash(undefined, model)).toBeNull();
    expect(promotionStateHash(data, model)).toBe(promotionContentHash(data, model));
  });
});

describe('promotion key', () => {
  it('normalizes scheme, host, default port, and trailing slashes; drops query, fragment, credentials', () => {
    expect(normalizeUpstreamUrl('HTTPS://Dev.Example.COM:443/cms/?x=1#y')).toBe(
      'https://dev.example.com/cms',
    );
    expect(normalizeUpstreamUrl('http://user:pw@localhost:4300/')).toBe('http://localhost:4300');
    expect(normalizeUpstreamUrl('http://[::1]:80')).toBe('http://[::1]');
  });

  it('is one key per upstream URL, workspace and set, whatever the URL spelling', () => {
    const changeSetId = '0f9a3c64-3b51-4a43-9d1f-6f5b8f2a9c10';
    const key = promotionKeyOf({ url: 'https://dev.example.com/', siteKey: 'main', changeSetId });
    expect(key).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      promotionKeyOf({
        url: 'HTTPS://dev.example.com:443',
        siteKey: 'main',
        changeSetId: changeSetId.toUpperCase(),
      }),
    ).toBe(key);
    expect(promotionKeyOf({ url: 'https://dev.example.com', siteKey: 'blog', changeSetId })).not.toBe(key);
    expect(promotionKeyOf({ url: 'https://staging.example.com', siteKey: 'main', changeSetId })).not.toBe(
      key,
    );
  });
});
