import {
  ANY_TARGET,
  embeddedComponentIds,
  isComponentDefinition,
  isInterfaceDefinition,
  isModelDefinition,
  routeKeyOf,
  routePathOf,
  type ComponentDefinition,
  type FieldDefinition,
  type InterfaceDefinition,
  type ModelDefinition,
  type ResolvedModelDefinition,
} from '@shapio/schema';
import { AppError } from '../helpers/appError.js';
import type { ActiveDefinition, SchemaById, SchemaSnapshot } from '../schema/snapshot.js';

/** Head states (ADR 0001): every entry has a draft per locale and, once published, a published head. */
export const HEAD_STATES = ['draft', 'published'] as const;
export type HeadState = (typeof HEAD_STATES)[number];

/** Unique-registry locale for shared (non-localized) fields: one value across every locale. */
export const SHARED_LOCALE = '*';

/** A collection or singleton resolved from a pinned snapshot, with what writes need to know about it. */
export type ContentModel = {
  /** The effective definition: inherited fields first (`inheritedFrom` set), then the model's own. */
  definition: ResolvedModelDefinition;
  /** Per-model version at the pinned snapshot (re-checked at commit). */
  version: number;
  revisionId: string;
  /**
   * The models this one extends, by ID, at the pinned snapshot: a parent change changes this model's shape
   * without changing its own version, so writes re-check these too and validators are cached by them.
   */
  ancestors: ReadonlyMap<string, { version: number; revisionId: string }>;
  /** Components reachable from the model's effective fields (directly or through other components). */
  components: ReadonlyMap<string, { definition: ComponentDefinition; version: number }>;
  /**
   * Where the model is served (plan polymorphic-types): its route key (`products/digital`) and its ancestors'
   * API IDs, root first. Set by the resolvers here; absent on models built by hand.
   */
  route?: ModelRoute;
  /**
   * The family roots with a home workspace that the model's relation fields (its own and its components') may
   * point at, with that home (plan shared-content, D8). A write from another workspace holds their shared
   * locks and re-checks their homes, so a home cannot be cleared while a link to it is being written. Absent
   * when there are none.
   */
  homedTargets?: ReadonlyMap<string, string>;
};

/**
 * `interfaces`: the route keys (plurals) of the interfaces the model implements, its ancestors' included
 * (plan interfaces), so an entry event can revalidate every interface list the entry appears in.
 */
export type ModelRoute = { key: string; ancestors: readonly string[]; interfaces?: readonly string[] };

/** Where a model is served: its nested route key, its ancestors' API IDs (root first), its interfaces' routes. */
export const modelRouteOf = (snapshot: SchemaById, definition: ModelDefinition): ModelRoute => {
  const ancestorIds = snapshot.ancestors(definition.id);
  const ancestors = ancestorIds
    .map((id) => snapshot.byId.get(id)?.definition)
    .filter((ancestor): ancestor is ModelDefinition => ancestor !== undefined && isModelDefinition(ancestor));
  const interfaces = snapshot.interfacesOf(definition.id).flatMap((id) => {
    const contract = snapshot.byId.get(id)?.definition;
    return contract && isInterfaceDefinition(contract) ? [routeKeyOf(contract)] : [];
  });
  return {
    key: routePathOf(definition, ancestors),
    ancestors: ancestors.map((ancestor) => ancestor.apiKey),
    interfaces,
  };
};

export const modelNotFound = (key: string) =>
  new AppError(404, 'MODEL_NOT_FOUND', `No content model "${key}"`, { modelKey: key });

const collectComponents = (snapshot: SchemaById, model: ModelDefinition): ContentModel['components'] => {
  const found = new Map<string, { definition: ComponentDefinition; version: number }>();
  const queue = embeddedComponentIds(model);
  while (queue.length > 0) {
    const id = queue.shift() as string;
    const active = snapshot.byId.get(id);
    if (!active || found.has(id) || !isComponentDefinition(active.definition)) {
      continue;
    }
    found.set(id, { definition: active.definition, version: active.version });
    queue.push(...embeddedComponentIds(active.definition));
  }
  return found;
};

const ancestorsOf = (snapshot: SchemaById, definition: ResolvedModelDefinition): ContentModel['ancestors'] =>
  new Map(
    definition.ancestorIds.flatMap((id) => {
      const ancestor = snapshot.byId.get(id);
      return ancestor ? [[id, { version: ancestor.version, revisionId: ancestor.revisionId }] as const] : [];
    }),
  );

/** `ContentModel.homedTargets`: the homed roots a relation of these fields may target (any kind of them). */
const homedTargetsOf = (
  snapshot: SchemaById,
  definition: ResolvedModelDefinition,
  components: ContentModel['components'],
): ReadonlyMap<string, string> | undefined => {
  if (snapshot.homedModelIds.size === 0) {
    return undefined;
  }
  const fields = [
    ...definition.fields,
    ...[...components.values()].flatMap((component) => component.definition.fields),
  ];
  const homed = new Map<string, string>();
  for (const field of fields) {
    if (field.type !== 'relation') {
      continue;
    }
    const target = field.settings.target;
    const contract = snapshot.byId.get(target)?.definition;
    const candidates =
      target === ANY_TARGET
        ? [...snapshot.homedModelIds]
        : contract && isInterfaceDefinition(contract)
          ? snapshot.implementedBy(target)
          : [target];
    for (const id of candidates) {
      const home = snapshot.homeOf(id);
      if (home !== null) {
        homed.set(snapshot.rootOf(id), home);
      }
    }
  }
  return homed.size > 0 ? homed : undefined;
};

const toContentModel = (
  snapshot: SchemaById,
  active: ActiveDefinition & { definition: ModelDefinition },
): ContentModel => {
  const definition = snapshot.resolve(active.definition.id) as ResolvedModelDefinition;
  const components = collectComponents(snapshot, definition);
  const homedTargets = homedTargetsOf(snapshot, definition, components);
  return {
    definition,
    version: active.version,
    revisionId: active.revisionId,
    ancestors: ancestorsOf(snapshot, definition),
    components,
    route: modelRouteOf(snapshot, definition),
    ...(homedTargets ? { homedTargets } : {}),
  };
};

const isModel = (
  active: ActiveDefinition | undefined,
): active is ActiveDefinition & { definition: ModelDefinition } =>
  active !== undefined && isModelDefinition(active.definition);

/**
 * Resolves `/api/…/content/:modelKey` through the registry at request time (CONTRIBUTING.md rule 2). Only a
 * site's view resolves API IDs: another site's model is not in it, so it reads as not found.
 */
export const resolveModel = (snapshot: SchemaSnapshot, modelKey: string): ContentModel => {
  const active = snapshot.modelsByApiKey.get(modelKey);
  if (!isModel(active)) {
    throw modelNotFound(modelKey);
  }
  return toContentModel(snapshot, active);
};

/**
 * Resolves the delivery and preview routes' `:modelKey`, the route key (`routeKeyOf`): the plural API ID
 * of a collection, the API ID of a singleton. A collection's singular API ID is not a route key (404).
 */
export const resolveRouteModel = (snapshot: SchemaSnapshot, routeKey: string): ContentModel => {
  const active = snapshot.modelsByRouteKey.get(routeKey);
  if (!active || !isModelDefinition(active.definition)) {
    throw modelNotFound(routeKey);
  }
  return resolveModel(snapshot, active.definition.apiKey);
};

/**
 * The API ID behind a route key: REST entry points translate with it, then call the services. A model's
 * route key or an interface's (its plural, plan interfaces); 404 for anything else.
 */
export const apiKeyOfRoute = (snapshot: SchemaSnapshot, routeKey: string): string => {
  const contract = snapshot.interfacesByRouteKey.get(routeKey);
  if (contract && !snapshot.modelsByRouteKey.has(routeKey)) {
    return contract.definition.apiKey;
  }
  return resolveRouteModel(snapshot, routeKey).definition.apiKey;
};

/**
 * What a content route reads (plan interfaces): one model (with its family, as always), or an interface
 * with the IDs of its members in the view, directly or through an ancestor (kinds included, singletons
 * too). An interface has no entries and no policy of its own: its reads are governed by each member's.
 */
export type ContentRoute =
  | { kind: 'model'; model: ContentModel }
  | { kind: 'interface'; definition: InterfaceDefinition; memberIds: readonly string[] };

/**
 * Resolves a content service's API ID (the delivery services and GraphQL are keyed by API ID; route keys are
 * translated first, `apiKeyOfRoute`) to a model or an interface. Models and interfaces share one
 * case-folded namespace, so at most one matches. 404 for anything else, a component included.
 */
export const resolveContentRoute = (snapshot: SchemaSnapshot, apiKey: string): ContentRoute => {
  const contract = snapshot.interfacesByApiKey.get(apiKey);
  if (contract && isInterfaceDefinition(contract.definition) && !snapshot.modelsByApiKey.has(apiKey)) {
    return {
      kind: 'interface',
      definition: contract.definition,
      memberIds: snapshot.implementedBy(contract.definition.id),
    };
  }
  return { kind: 'model', model: resolveModel(snapshot, apiKey) };
};

/** By stable ID: works on a view and on the full set (jobs and conversions that already know the site). */
export const resolveModelById = (snapshot: SchemaById, modelId: string): ContentModel | undefined => {
  const active = snapshot.byId.get(modelId);
  return isModel(active) ? toContentModel(snapshot, active) : undefined;
};

/** Whether a field's value differs per locale. Fields of a non-localized model are always shared. */
export const isLocalizedField = (model: ModelDefinition, field: FieldDefinition): boolean =>
  model.localized && field.localized;

/** Fields the API exposes (deprecated fields keep their stored values but are hidden). */
export const liveFields = (fields: readonly FieldDefinition[]): FieldDefinition[] =>
  fields.filter((field) => !field.deprecated);

export const findFieldByApiKey = (
  fields: readonly FieldDefinition[],
  apiKey: string,
): FieldDefinition | undefined => fields.find((field) => field.apiKey === apiKey && !field.deprecated);
