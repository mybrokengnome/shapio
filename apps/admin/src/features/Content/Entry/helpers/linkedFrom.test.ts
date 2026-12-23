import type { EntryReferrer } from '@shapio/client';
import type { ModelDefinition } from '@shapio/schema';
import { describe, expect, it } from 'vitest';
import { linkedFromGroups, linkedFromTotal } from './linkedFrom';

const model = (id: string, label: string) => ({ id, label, apiKey: id }) as unknown as ModelDefinition;
const referrer = (entryId: string, modelId: string) =>
  ({ entryId, modelId, locale: 'en', state: 'draft', title: entryId, status: 'draft' }) as EntryReferrer;

const models = new Map([
  ['post', model('post', 'Post')],
  ['page', model('page', 'Page')],
  ['guide', model('guide', 'Guide')],
]);

describe('linkedFromGroups', () => {
  it('groups the listed entries by type, most first and ties by label, with every entry counted', () => {
    const groups = linkedFromGroups(
      {
        referrers: [
          referrer('p1', 'post'),
          referrer('h1', 'page'),
          referrer('p2', 'post'),
          referrer('g1', 'guide'),
        ],
        byModel: [
          { modelId: 'page', entries: 1 },
          { modelId: 'post', entries: 14 },
          { modelId: 'guide', entries: 1 },
        ],
      },
      models,
    );
    expect(
      groups.map((group) => [group.model.label, group.total, group.entries.map((item) => item.entryId)]),
    ).toEqual([
      ['Post', 14, ['p1', 'p2']],
      ['Guide', 1, ['g1']],
      ['Page', 1, ['h1']],
    ]);
    expect(linkedFromTotal(groups)).toBe(16);
  });

  it('leaves out a type the schema does not know yet', () => {
    const groups = linkedFromGroups(
      { referrers: [referrer('x1', 'unknown')], byModel: [{ modelId: 'unknown', entries: 3 }] },
      models,
    );
    expect(groups).toEqual([]);
    expect(linkedFromTotal(groups)).toBe(0);
  });
});
