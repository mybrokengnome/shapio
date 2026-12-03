import { hashDefinition, normalizeDefinition, type SchemaDefinition } from '@shapio/schema';
import { describe, expect, it } from 'vitest';
import type { ActiveDefinition } from '../../schema/snapshot.js';
import type { PromotionDefinitionRecord } from './format.js';
import { promotionPin, promotionPinKey } from './hash.js';
import { decideDependency } from './planDefinitions.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

const note = (label: string): SchemaDefinition =>
  normalizeDefinition({
    id: uuid(1),
    kind: 'collection',
    apiKey: 'note',
    label,
    fields: [{ id: uuid(11), apiKey: 'text', label: 'Text', type: 'string' }],
  });

const record = (definition: SchemaDefinition): PromotionDefinitionRecord => ({
  type: 'definition',
  id: definition.id,
  kind: 'collection',
  scope: 'site',
  beforeHash: null,
  definition: definition,
  dependency: true,
});

const activeOf = async (definition: SchemaDefinition): Promise<ActiveDefinition> => ({
  definition,
  siteId: uuid(500),
  version: 4,
  revisionId: uuid(99),
  hash: await hashDefinition(definition),
  activatedAt: new Date(0),
});

const pinning = { pinKey: promotionPinKey('test-signing-secret'), siteId: uuid(500) };
const pinOf = (hash: string | null) =>
  promotionPin(pinning.pinKey, { siteId: pinning.siteId, kind: 'definition', id: uuid(1) }, hash);

describe("a definition the set's entries need (plan promotion §5)", () => {
  it('creates it in the arrived set when it is missing here', async () => {
    const upstream = note('Note');
    const decided = await decideDependency(record(upstream), undefined, upstream, [], pinning);
    expect(decided.item).toMatchObject({
      action: 'create',
      dependency: true,
      baseVersion: null,
      targetPin: pinOf(null),
    });
    expect(decided.draft).toMatchObject({ definitionId: uuid(1), baseVersion: null, shared: false });
  });

  it('does nothing, and lists nothing, when it is the same here', async () => {
    const upstream = note('Note');
    const decided = await decideDependency(
      record(upstream),
      await activeOf(note('Note')),
      upstream,
      [],
      pinning,
    );
    expect(decided).toEqual({ item: null });
  });

  it('is a conflict when it differs here, unless the upstream version is chosen for the version seen', async () => {
    const upstream = note('Note');
    const here = await activeOf(note('Notes here'));
    const refused = await decideDependency(record(upstream), here, upstream, [], pinning);
    expect(refused.item).toMatchObject({
      action: 'conflict',
      reason: 'definitionDiffers',
      dependency: true,
      targetPin: pinOf(here.hash),
      before: here.definition,
      after: upstream,
    });
    expect(refused.draft).toBeUndefined();

    // A choice pinned to another version of the definition here does not count: it is out of date.
    const stale = await decideDependency(
      record(upstream),
      here,
      upstream,
      [{ definitionId: uuid(1), targetPin: pinOf(`sha256:${'0'.repeat(64)}`) }],
      pinning,
    );
    expect(stale.item).toMatchObject({ action: 'conflict', reason: 'staleOverwrite' });

    // The raw hash is not a pin: a client cannot choose by a content hash it computed itself.
    const byHash = await decideDependency(
      record(upstream),
      here,
      upstream,
      [{ definitionId: uuid(1), targetPin: `pin:${here.hash.slice('sha256:'.length)}` }],
      pinning,
    );
    expect(byHash.item).toMatchObject({ action: 'conflict', reason: 'staleOverwrite' });
    // A pin made for another workspace does not count here.
    const elsewhere = await decideDependency(
      record(upstream),
      here,
      upstream,
      [
        {
          definitionId: uuid(1),
          targetPin: promotionPin(
            pinning.pinKey,
            { siteId: uuid(501), kind: 'definition', id: uuid(1) },
            here.hash,
          ),
        },
      ],
      pinning,
    );
    expect(elsewhere.item).toMatchObject({ action: 'conflict', reason: 'staleOverwrite' });

    const chosen = await decideDependency(
      record(upstream),
      here,
      upstream,
      [{ definitionId: uuid(1), targetPin: pinOf(here.hash) }],
      pinning,
    );
    expect(chosen.item).toMatchObject({ action: 'update', overwrite: true, baseVersion: 4 });
    expect(chosen.draft).toMatchObject({ definitionId: uuid(1), baseVersion: 4, definition: upstream });
  });
});
