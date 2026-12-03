import { DEFINITION_KINDS, isModelDefinition, type SchemaDefinition } from '@shapio/schema';
import type { ActiveDefinition, SchemaSnapshot } from '../../schema/snapshot.js';
import type { PromotionDefinitionRecord } from './format.js';

/**
 * The definitions a promotion bundle carries because its entries need them (plan promotion §6): schema is
 * often created or changed live, outside any change set, so a set's entries may need definitions the set never
 * touched. For each model of an entry the set publishes: the model, the collection it extends (and so on up
 * its family), the interfaces it implements, and every component, dynamic zone component and relation target
 * its fields name, transitively, each as it was right after the set shipped. Definitions the set itself changed
 * are carried once, as the set's own records. The target decides per dependency: the same there, nothing to
 * do; missing, created by the arrived set; different, a conflict unless the puller takes the upstream's version.
 */

/** The definitions one definition names: what extends, implements and its fields reference. */
export const referencedDefinitionIds = (definition: SchemaDefinition): string[] => [
  ...(isModelDefinition(definition)
    ? [...(definition.extends ? [definition.extends] : []), ...(definition.implements ?? [])]
    : []),
  ...definition.fields.flatMap((field) => {
    switch (field.type) {
      case 'relation':
        return [field.settings.target];
      case 'component':
        return [field.settings.component];
      case 'dynamiczone':
        return field.settings.components;
      default:
        return [];
    }
  }),
];

const isDefinitionKind = (kind: string): kind is PromotionDefinitionRecord['kind'] =>
  (DEFINITION_KINDS as readonly string[]).includes(kind);

/** Every definition `roots` need in `view`, roots included, in discovery order (unknown IDs are skipped). */
export const dependencyClosure = (view: SchemaSnapshot, roots: Iterable<string>): ActiveDefinition[] => {
  const found = new Map<string, ActiveDefinition>();
  const pending = [...roots];
  for (let id = pending.shift(); id !== undefined; id = pending.shift()) {
    const active = found.has(id) ? undefined : view.byId.get(id);
    if (active) {
      found.set(id, active);
      pending.push(...referencedDefinitionIds(active.definition));
    }
  }
  return [...found.values()];
};

/**
 * The dependency records of a bundle: the closure of the models its publishing entries use, at the version
 * after the ship, without the definitions the set's own records carry.
 */
export const dependencyRecords = (
  view: SchemaSnapshot,
  modelIds: Iterable<string>,
  carried: ReadonlySet<string>,
): PromotionDefinitionRecord[] =>
  dependencyClosure(view, modelIds)
    .filter((active) => !carried.has(active.definition.id) && isDefinitionKind(active.definition.kind))
    .map((active) => ({
      type: 'definition',
      id: active.definition.id,
      kind: active.definition.kind,
      scope: active.siteId === null ? 'network' : 'site',
      beforeHash: null,
      definition: active.definition,
      dependency: true,
    }));
