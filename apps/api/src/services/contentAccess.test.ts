import { normalizeDefinition, type SchemaDefinition } from '@shapio/schema';
import { describe, expect, it, vi } from 'vitest';
import { SHARED_ENTRY_ERRORS } from '../constants/sharedEntries.js';
import type { PermissionEvaluator, Principal } from '../permissions/types.js';
import { buildSnapshot, type ActiveDefinition } from '../schema/snapshot.js';
import {
  entryModelWithPolicy,
  homedElsewhere,
  modelWithPolicy,
  type ContentServiceContext,
} from './contentAccess.js';

const findLive = vi.hoisted(() => vi.fn());
vi.mock('../repositories/entries.js', () => ({ findLive }));

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const HOME = uuid(500);
const READER = uuid(501);
const active = (definition: SchemaDefinition, homeSiteId: string | null = null): ActiveDefinition => ({
  definition,
  version: 1,
  revisionId: uuid(99),
  hash: 'stored',
  activatedAt: new Date(0),
  siteId: null,
  homeSiteId,
});
const collection = (n: number, apiKey: string, extendsId?: string) =>
  normalizeDefinition({
    id: uuid(n),
    kind: 'collection',
    apiKey,
    pluralApiKey: `${apiKey}s`,
    label: apiKey,
    ...(extendsId ? { extends: extendsId } : {}),
    fields: [],
  });

const definitions = [
  active(collection(1, 'author'), HOME),
  active(collection(2, 'guest', uuid(1))),
  active(collection(3, 'post')),
];

const contextOn = (siteId: string) => {
  const evaluate = vi.fn(async () => ({ allowed: true, rowFilter: null }));
  const context = {
    snapshot: buildSnapshot(1, definitions, [], siteId),
    permissions: { evaluate } as unknown as PermissionEvaluator,
    actor: { kind: 'anonymous' } as unknown as Principal,
    site: { id: siteId, key: siteId },
    db: {},
  } as unknown as ContentServiceContext;
  return { context, evaluate };
};

const codeOf = async (call: Promise<unknown>) =>
  call.then(
    () => 'allowed',
    (error: { code?: string }) => error.code,
  );

describe('writes to shared entries (plan shared-content, D5)', () => {
  it('refuses every action but read from another workspace, before evaluating any role', async () => {
    const { context, evaluate } = contextOn(READER);
    for (const action of ['create', 'update', 'delete', 'publish'] as const) {
      expect(await codeOf(modelWithPolicy(context, 'author', action))).toBe(SHARED_ENTRY_ERRORS.homeOnly);
      expect(await codeOf(entryModelWithPolicy(context, 'author', uuid(77), action))).toBe(
        SHARED_ENTRY_ERRORS.homeOnly,
      );
    }
    // A child kind's home is its root's.
    expect(await codeOf(modelWithPolicy(context, 'guest', 'update'))).toBe(SHARED_ENTRY_ERRORS.homeOnly);
    expect(evaluate).not.toHaveBeenCalled();
    expect(findLive).not.toHaveBeenCalled();
    expect(await codeOf(modelWithPolicy(context, 'author', 'read'))).toBe('allowed');
    expect(await codeOf(modelWithPolicy(context, 'post', 'update'))).toBe('allowed');
  });

  it('lets the home write as before', async () => {
    const { context } = contextOn(HOME);
    expect(await codeOf(modelWithPolicy(context, 'author', 'update'))).toBe('allowed');
  });

  it('tells where a model is homed elsewhere', () => {
    const snapshot = buildSnapshot(1, definitions, [], READER);
    expect(homedElsewhere(snapshot, READER, uuid(2))).toBe(true);
    expect(homedElsewhere(snapshot, HOME, uuid(2))).toBe(false);
    expect(homedElsewhere(snapshot, READER, uuid(3))).toBe(false);
  });
});
