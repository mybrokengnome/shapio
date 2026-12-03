import type { ComponentDefinition, FieldDefinition } from '@shapio/schema';
import { describe, expect, it } from 'vitest';
import type { PromotionItem } from '../content/promotion/format.js';
import { promotionContentHash, type HashModel } from '../content/promotion/hash.js';
import {
  draftFollows,
  expectedStateHash,
  findGuardFailures,
  promotionTargetMoved,
  type GuardTarget,
} from './promotionGuard.js';

const field = (id: string, type: string, settings: Record<string, unknown> = {}) =>
  ({ id, apiKey: id, label: id, type, settings }) as unknown as FieldDefinition;

const link = {
  id: 'c-link',
  kind: 'component',
  fields: [field('text', 'string')],
} as unknown as ComponentDefinition;

/** `links` holds components: their `__id`s are item IDs. */
const model = {
  definition: {
    fields: [
      field('title', 'string'),
      field('links', 'component', { component: 'c-link', repeatable: true }),
    ],
  },
  components: new Map([['c-link', { definition: link, version: 1 }]]),
} as unknown as HashModel;

/** The same stored data under a model where `links` was plain JSON: its `__id`s are content. */
const jsonModel = {
  definition: { fields: [field('title', 'string'), field('links', 'json')] },
  components: new Map(),
} as unknown as HashModel;

const live = { title: 'Live', links: [{ __id: 'aaaaaaaaaaaa', text: 'one' }] };
const liveElsewhere = { title: 'Live', links: [{ __id: 'zzzzzzzzzzzz', text: 'one' }] };
const legacy = { title: 'Live', links: [{ text: 'one' }] };

const promotion = (overrides: Partial<PromotionItem> = {}): PromotionItem => ({
  data: { title: 'Next' },
  expectedHash: promotionContentHash(liveElsewhere, model),
  source: { revisionId: null, createdAt: null },
  pulledBy: { type: 'admin', id: '00000000-0000-4000-8000-000000000001' },
  ...overrides,
});

const target = (overrides: Partial<GuardTarget> = {}): GuardTarget => ({
  ref: 'item-1',
  entryId: 'entry-1',
  locale: 'en',
  promotion: promotion(),
  current: live,
  model,
  ...overrides,
});

describe('the pulled items guard (plan promotion §5.1)', () => {
  it('passes when the content live here is what the upstream had live, item IDs aside', () => {
    expect(findGuardFailures([target()])).toEqual([]);
    // Legacy items stored without IDs here hash as the same content.
    expect(findGuardFailures([target({ current: legacy })])).toEqual([]);
  });

  it('refuses content that moved here, naming every failing item', () => {
    const failures = findGuardFailures([
      target({ current: { ...live, title: 'Edited here' } }),
      target({ ref: 'item-2', entryId: 'entry-2' }),
      target({ ref: 'item-3', entryId: 'entry-3', current: null }),
    ]);
    expect(failures.map((failure) => failure.itemId)).toEqual(['item-1', 'item-3']);
    expect(failures[0]).toEqual({ itemId: 'item-1', entryId: 'entry-1', locale: 'en' });
    // Entries the shipper may not read are counted, never named; no content hash appears (security review N3).
    const error = promotionTargetMoved(failures.slice(0, 1), 1);
    expect(error).toMatchObject({
      statusCode: 409,
      code: 'PROMOTION_TARGET_MOVED',
      details: { items: [failures[0]], hidden: 1 },
    });
    expect(error.message).toBe('2 entries changed on this workspace since the change set was pulled');
    expect(JSON.stringify(error.details)).not.toMatch(/sha256|Hash/);
  });

  it('expects nothing live when the upstream had nothing published (null)', () => {
    const fresh = promotion({ expectedHash: null });
    expect(findGuardFailures([target({ promotion: fresh, current: null })])).toEqual([]);
    expect(findGuardFailures([target({ promotion: fresh })])).toHaveLength(1);
  });

  it('expects the dry run state instead when an overwrite was chosen, and only that state', () => {
    const edited = { ...live, title: 'Edited here' };
    const overwrite = promotion({ overwrite: { targetHash: promotionContentHash(edited, model) } });
    expect(expectedStateHash(overwrite)).toBe(promotionContentHash(edited, model));
    expect(findGuardFailures([target({ promotion: overwrite, current: edited })])).toEqual([]);
    // A further edit after the dry run refuses again; so does going back to the upstream's expected state.
    expect(
      findGuardFailures([target({ promotion: overwrite, current: { ...live, title: 'Again' } })]),
    ).toHaveLength(1);
    expect(findGuardFailures([target({ promotion: overwrite })])).toHaveLength(1);
    // An overwrite of a state with nothing live expects nothing live.
    const overNothing = promotion({ overwrite: { targetHash: null } });
    expect(findGuardFailures([target({ promotion: overNothing, current: null })])).toEqual([]);
  });

  it('hashes the state with the model it was stored under (before a schema change of the same ship)', () => {
    // Under the JSON model the IDs are content, so the same stored value is another state.
    expect(findGuardFailures([target({ model: jsonModel })])).toHaveLength(1);
    const underJson = promotion({ expectedHash: promotionContentHash(live, jsonModel) });
    expect(findGuardFailures([target({ promotion: underJson, model: jsonModel })])).toEqual([]);
  });
});

describe('the draft follows a pulled publish when clean (plan promotion §5.3)', () => {
  const head = (data: Record<string, unknown>, autosaved = false) => ({
    data,
    autosaved_at: autosaved ? new Date() : null,
  });

  it('follows when the locale has no draft (an entry the pull created)', () => {
    expect(draftFollows(undefined, undefined, model)).toBe(true);
  });

  it('follows a draft holding what was live, whatever its item IDs', () => {
    expect(draftFollows(head(liveElsewhere), head(live), model)).toBe(true);
    expect(draftFollows(head(legacy), head(live), model)).toBe(true);
  });

  it('keeps a draft with other content, an autosaved draft, and a draft of an entry not live', () => {
    expect(draftFollows(head({ ...live, title: 'Work in progress' }), head(live), model)).toBe(false);
    expect(draftFollows(head(live, true), head(live), model)).toBe(false);
    expect(draftFollows(head(live), undefined, model)).toBe(false);
  });
});
