import DataLoader from 'dataloader';
import type { MemberReads } from '../../../content/compiler/compile.js';
import { relationTargetKey, type RelationTarget } from '../../../content/relationTarget.js';
import type { ContentServiceContext } from '../../../services/contentAccess.js';
import {
  loadDeliveryEntries,
  loadDeliveryLocalizations,
  sourceOf,
  type DeliveryEntry,
} from '../../../services/contentBatchReads.js';
import { homesFor } from '../../../services/sharedEntryHomes.js';
import type { SchemaSnapshot } from '../../snapshot.js';
import type { ReadScope } from './context.js';

/**
 * Per-request DataLoaders (ADR 0006): relation targets (per relation target: a model's family, an interface's
 * members, any entry) and `localizations` (per model) are batched per target and
 * read scope (site, locale, fallback, draft/published, snapshot), so a list of N entries costs one query per
 * relation field and level, never N. Media views are resolved inside each batch's projection. Where homed
 * types are read from (plan shared-content, D2) is resolved once per request and source, not per batch.
 */
export type GraphqlLoaders = {
  entries: (
    snapshot: SchemaSnapshot,
    target: RelationTarget,
    scope: ReadScope,
  ) => DataLoader<string, DeliveryEntry | null>;
  localizations: (
    snapshot: SchemaSnapshot,
    modelId: string,
    scope: ReadScope,
  ) => DataLoader<string, DeliveryEntry[]>;
};

/**
 * `subject` is a model ID (`localizations`) or a relation target's key (`relationTargetKey`). `lens`: the
 * schema version a lensed request reads in (plan schema-lenses), so its entries, shaped for that version, are
 * never shared with a read in another shape.
 */
const keyOf = (
  kind: string,
  siteId: string,
  lens: number | null,
  snapshot: SchemaSnapshot,
  subject: string,
  scope: ReadScope,
) =>
  JSON.stringify([
    kind,
    siteId,
    lens,
    snapshot.version,
    subject,
    scope.locale ?? null,
    scope.fallback,
    scope.drafts,
    scope.snapshot ?? null,
  ]);

export const createLoaders = (
  siteId: () => string,
  content: (snapshot: SchemaSnapshot) => Promise<ContentServiceContext>,
  lens: number | null = null,
): GraphqlLoaders => {
  const loaders = new Map<string, DataLoader<string, unknown>>();
  const homes = new Map<string, Promise<MemberReads>>();
  const homesOf = (context: ContentServiceContext, scope: ReadScope): Promise<MemberReads> => {
    const source = sourceOf(scope);
    const key = JSON.stringify([context.site.id, context.snapshot.version, source]);
    let found = homes.get(key);
    if (!found) {
      found = homesFor({ db: context.db, snapshot: context.snapshot, siteId: context.site.id }, source);
      homes.set(key, found);
    }
    return found;
  };
  const memo = <V>(key: string, create: () => DataLoader<string, V>): DataLoader<string, V> => {
    let loader = loaders.get(key) as DataLoader<string, V> | undefined;
    if (!loader) {
      loader = create();
      loaders.set(key, loader);
    }
    return loader;
  };
  return {
    entries: (snapshot, target, scope) =>
      memo(
        keyOf('entries', siteId(), lens, snapshot, relationTargetKey(target), scope),
        () =>
          new DataLoader<string, DeliveryEntry | null>(async (ids) => {
            const context = await content(snapshot);
            const found = await loadDeliveryEntries(context, target, ids, {
              ...scope,
              homes: homesOf(context, scope),
            });
            return ids.map((id) => found.get(id) ?? null);
          }),
      ),
    localizations: (snapshot, modelId, scope) =>
      memo(
        keyOf('localizations', siteId(), lens, snapshot, modelId, scope),
        () =>
          new DataLoader<string, DeliveryEntry[]>(async (ids) => {
            const context = await content(snapshot);
            const found = await loadDeliveryLocalizations(context, modelId, ids, {
              ...scope,
              homes: homesOf(context, scope),
            });
            return ids.map((id) => found.get(id) ?? []);
          }),
      ),
  };
};
