import type { FieldDefinition } from '@shapio/schema';
import { beforeAll, describe, expect, it } from 'vitest';
import { initI18n } from '@/app/i18n';
import type { SharedEntryHome } from '@/hooks/useSharedEntryHomes';
import { homeRelationIssueOf } from './linkedEntryHome';

const MAIN: SharedEntryHome = { siteId: 's1', key: 'main', name: 'Main', canOpen: true };
const relation = (target: string) =>
  ({ type: 'relation', settings: { target } }) as unknown as FieldDefinition;
const homeOf = (modelId: string | undefined) => (modelId === 'author' ? MAIN : undefined);

beforeAll(async () => {
  await initI18n();
});

describe('homeRelationIssueOf', () => {
  it('says the home has not published the linked entry', () => {
    expect(homeRelationIssueOf({ code: 'RELATION_TARGET_MISSING' }, relation('author'), homeOf)).toBe(
      "Main hasn't published this entry, so it can't be linked yet. Pick a published one, or publish it there first.",
    );
  });

  it('leaves other targets and other issues to the usual wording', () => {
    expect(
      homeRelationIssueOf({ code: 'RELATION_TARGET_MISSING' }, relation('post'), homeOf),
    ).toBeUndefined();
    expect(homeRelationIssueOf({ code: 'REQUIRED' }, relation('author'), homeOf)).toBeUndefined();
  });
});
