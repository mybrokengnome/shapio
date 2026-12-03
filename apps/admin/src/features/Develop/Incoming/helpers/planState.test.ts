import type { PromotionOverwrite, PromotionPlan } from '@shapio/client';
import { describe, expect, it } from 'vitest';
import { DIFFERING_DEPENDENCY, HOME_ID, SPRING_PLAN } from '@/test/promotionFixtures';
import {
  definitionKey,
  definitionOverwriteOf,
  entryKey,
  entryOverwriteOf,
  isBlocked,
  overwriteCounts,
  overwritesOf,
  planBlockers,
  planCounts,
  staleChoiceKeys,
  type OverwriteChoices,
} from './planState';

const homeKey = `${HOME_ID}/en`;
const homePin = `pin:${'b'.repeat(64)}`;
const none: OverwriteChoices = new Map();
const choicesOf = (entries: Array<[string, PromotionOverwrite]>): OverwriteChoices => new Map(entries);

describe('dry run plan state', () => {
  it('waits for a choice on an entry published here since, then sends it with the hash it saw', () => {
    expect(planBlockers(SPRING_PLAN, none)).toEqual({
      definitions: 0,
      entries: 0,
      unchosenDefinitions: 0,
      unchosen: 1,
      restricted: 0,
      media: 0,
      refused: 0,
    });
    expect(isBlocked(planBlockers(SPRING_PLAN, none))).toBe(true);
    const home = SPRING_PLAN.entries[1]!;
    const chosen = choicesOf([[homeKey, entryOverwriteOf(home)!]]);
    expect(isBlocked(planBlockers(SPRING_PLAN, chosen))).toBe(false);
    expect(overwritesOf(SPRING_PLAN, chosen)).toEqual([
      { entryId: HOME_ID, locale: 'en', targetPin: homePin },
    ]);
  });

  it('drops a choice made against content that changed here since (another pin)', () => {
    const stale = choicesOf([[homeKey, { entryId: HOME_ID, locale: 'en', targetPin: 'pin:old' }]]);
    expect(planBlockers(SPRING_PLAN, stale).unchosen).toBe(1);
    expect(overwritesOf(SPRING_PLAN, stale)).toEqual([]);
  });

  it('keeps offering a choice the dry run ran again with (the entry reads as updated then)', () => {
    const home = { ...SPRING_PLAN.entries[1]!, status: 'updated' as const, reason: null, overwrite: true };
    const plan: PromotionPlan = { ...SPRING_PLAN, entries: [home] };
    expect(planBlockers(plan, none).unchosen).toBe(1);
    expect(overwritesOf(plan, choicesOf([[homeKey, entryOverwriteOf(home)!]]))).toHaveLength(1);
  });

  it('cannot overwrite any other conflict, a schema conflict, a file conflict, or a refused right', () => {
    const blocked: PromotionPlan = {
      ...SPRING_PLAN,
      definitions: [{ ...SPRING_PLAN.definitions[0]!, action: 'conflict', reason: 'changedOnBoth' }],
      entries: SPRING_PLAN.entries.map((entry) => ({ ...entry, reason: 'otherModel', status: 'conflict' })),
      media: {
        ...SPRING_PLAN.media,
        conflicts: [{ assetId: 'a', reason: 'checksum', detail: null }],
      },
      permissions: {
        refused: [
          { kind: 'model', id: null, apiKey: 'article', action: 'contentWrite', message: 'Write article' },
        ],
      },
    };
    const everyKey = choicesOf(blocked.entries.map((entry) => [entryKey(entry), entryOverwriteOf(entry)!]));
    expect(planBlockers(blocked, everyKey)).toEqual({
      definitions: 1,
      entries: 2,
      unchosenDefinitions: 0,
      unchosen: 0,
      restricted: 0,
      media: 1,
      refused: 1,
    });
    expect(overwritesOf(blocked, everyKey)).toEqual([]);
  });

  it('counts what the pull brings, leaving out definitions already here', () => {
    expect(planCounts(SPRING_PLAN)).toEqual({ definitions: 1, entries: 2, media: 1, bytes: 482_133 });
  });

  it('waits for a choice on a definition the entries need that differs here, then sends its pin', () => {
    const plan: PromotionPlan = { ...SPRING_PLAN, definitions: [DIFFERING_DEPENDENCY], entries: [] };
    expect(planBlockers(plan, none)).toMatchObject({ definitions: 0, unchosenDefinitions: 1 });
    const overwrite = definitionOverwriteOf(DIFFERING_DEPENDENCY);
    expect(overwrite).toEqual({
      definitionId: DIFFERING_DEPENDENCY.id,
      targetPin: DIFFERING_DEPENDENCY.targetPin,
    });
    const chosen = choicesOf([[definitionKey(DIFFERING_DEPENDENCY), overwrite]]);
    expect(isBlocked(planBlockers(plan, chosen))).toBe(false);
    expect(overwritesOf(plan, chosen)).toEqual([overwrite]);
    expect(overwriteCounts(overwritesOf(plan, chosen))).toEqual({ entries: 0, definitions: 1 });
  });

  it('keeps any other definition conflict blocked, even when it is something the entries need', () => {
    const changedHere = { ...DIFFERING_DEPENDENCY, reason: 'otherScope' };
    const chosen = choicesOf([[definitionKey(changedHere), definitionOverwriteOf(changedHere)]]);
    expect(planBlockers({ ...SPRING_PLAN, definitions: [changedHere], entries: [] }, chosen)).toMatchObject({
      definitions: 1,
      unchosenDefinitions: 0,
    });
  });

  it('leaves entries already here out of what the pull brings', () => {
    const plan: PromotionPlan = {
      ...SPRING_PLAN,
      entries: [{ ...SPRING_PLAN.entries[0]!, status: 'unchanged' }],
    };
    expect(planCounts(plan).entries).toBe(0);
  });

  it('blocks on entries the caller may not read in full, which offer no overwrite', () => {
    const hidden = {
      ...SPRING_PLAN.entries[0]!,
      status: 'restricted' as const,
      title: null,
      targetPin: null,
      fields: [],
    };
    const plan: PromotionPlan = { ...SPRING_PLAN, entries: [hidden] };
    expect(planBlockers(plan, none)).toMatchObject({ restricted: 1, unchosen: 0, entries: 0 });
    expect(entryOverwriteOf(hidden)).toBeNull();
  });

  it('names the choices the plan calls out of date, so the dry run runs again without them', () => {
    const plan: PromotionPlan = {
      ...SPRING_PLAN,
      definitions: [{ ...DIFFERING_DEPENDENCY, reason: 'staleOverwrite' }],
      entries: [{ ...SPRING_PLAN.entries[1]!, reason: 'staleOverwrite' }],
    };
    expect(staleChoiceKeys(plan)).toEqual([homeKey, definitionKey(DIFFERING_DEPENDENCY)]);
    // Out of date is not overwritable: it blocks until the dry run runs again.
    expect(planBlockers(plan, none)).toMatchObject({ entries: 1, definitions: 1, unchosen: 0 });
  });
});
