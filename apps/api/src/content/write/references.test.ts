import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../db/index.js';
import type { RelationReference } from '../validator/index.js';
import { findTargetIssues, type HomeOf } from './references.js';

const rows = vi.hoisted(() => ({
  current: [] as Array<{ id: string; model_id: string; site_id: string; deleted_at: Date | null }>,
}));

vi.mock('../../repositories/entries.js', () => ({
  findByIds: vi.fn(async (ids: readonly string[]) => rows.current.filter((row) => ids.includes(row.id))),
}));

const SITE = 'site-b';
const HOME = 'site-h';
const OTHER = 'site-c';
const AUTHOR = 'model-author';
const GUEST = 'model-guest';
const TAG = 'model-tag';

const homeOf: HomeOf = (modelId) => (modelId === AUTHOR || modelId === GUEST ? HOME : null);
const executor = {} as Database;

const reference = (entryIds: string[], targetModelIds: readonly string[] | null = [AUTHOR, GUEST]) =>
  ({
    path: '/author',
    fieldId: 'field-author',
    targetModelId: targetModelIds === null ? '*' : AUTHOR,
    targetModelIds,
    entryIds,
  }) satisfies RelationReference;

const missing = async (
  references: RelationReference[],
  options: { homes?: boolean; sent?: ReadonlyMap<string, ReadonlySet<string>> } = {},
) =>
  (
    await findTargetIssues(
      executor,
      { relations: references, media: [], ...(options.homes === false ? {} : { homeOf }) },
      { siteId: SITE, lock: false, ...(options.sent ? { sentRelations: options.sent } : {}) },
    )
  ).map((issue) => issue.message.split(' ')[1]);

describe('relation targets with shared entries (plan shared-content, D8)', () => {
  beforeEach(() => {
    rows.current = [
      { id: 'author-live', model_id: AUTHOR, site_id: HOME, deleted_at: null },
      { id: 'guest-live', model_id: GUEST, site_id: HOME, deleted_at: null },
      { id: 'author-deleted', model_id: AUTHOR, site_id: HOME, deleted_at: new Date(0) },
      { id: 'tag-elsewhere', model_id: TAG, site_id: OTHER, deleted_at: null },
      { id: 'tag-own', model_id: TAG, site_id: SITE, deleted_at: null },
    ];
  });

  it('accepts a live entry of a homed model in its home, any kind of it', async () => {
    expect(await missing([reference(['author-live', 'guest-live'])])).toEqual([]);
  });

  it('refuses the same entry without homes, as before shared entries', async () => {
    expect(await missing([reference(['author-live'])], { homes: false })).toEqual(['author-live']);
  });

  it('refuses a deleted home entry, a missing ID, and a model the field does not accept', async () => {
    expect(await missing([reference(['author-deleted', 'nothing', 'tag-own'])])).toEqual([
      'author-deleted',
      'nothing',
      'tag-own',
    ]);
  });

  it('accepts any entry of the site or a home, never another workspace’s own entries', async () => {
    expect(await missing([reference(['author-live', 'tag-own', 'tag-elsewhere'], null)])).toEqual([
      'tag-elsewhere',
    ]);
  });

  it('keeps a put-back home entry even when deleted, never another workspace’s entry', async () => {
    const sent = new Map([['/author', new Set<string>()]]);
    expect(await missing([reference(['author-deleted', 'tag-elsewhere'], null)], { sent })).toEqual([
      'tag-elsewhere',
    ]);
  });

  it('refuses a homed model’s entry that sits outside its home', async () => {
    rows.current.push({ id: 'author-astray', model_id: AUTHOR, site_id: SITE, deleted_at: null });
    expect(await missing([reference(['author-astray'])])).toEqual(['author-astray']);
  });
});
