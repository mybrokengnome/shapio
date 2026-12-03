import type { Transaction } from 'kysely';
import { LOCK_NAMESPACE } from '../../constants/lockKeys.js';
import { acquireXactLockShared, lockKeyFromId } from '../../db/advisoryLocks.js';
import type { Database } from '../../db/index.js';
import { isDeadlock } from '../../db/sql/errors.js';
import type { DB } from '../../db/types.js';
import * as contentGuardsRepository from '../../repositories/contentGuards.js';
import { schemaChanged, unknownLocale } from '../errors.js';
import { trackWriteAttempt } from '../hooks.js';
import type { ContentModel } from '../model.js';

/**
 * Steps 1 and 2 of the write policy (see `runEntryWrite`) for one or several models: their shared advisory
 * locks in key order (the order activations use, so two writers never wait on each other in a cycle),
 * then a re-check that each model, every model it extends and every component it embeds are still at the
 * versions the request validated against. Throws 409 SCHEMA_CHANGED otherwise.
 */
export const guardModelVersions = async (
  trx: Transaction<DB>,
  models: readonly ContentModel[],
  /** The site the write is on: a definition that is no longer in its view counts as changed. */
  siteId: string,
): Promise<void> => {
  // Ancestors' keys too: an activation of a parent locks it, and the child's shape depends on it.
  // And the roots of shared entries homed elsewhere that a relation may link to (plan shared-content, D8):
  // clearing a home is an activation of that family, so it cannot pass its link check while this write adds one.
  const homed = homedTargetsElsewhere(models, siteId);
  const lockedIds = [
    ...models.flatMap((model) => [model.definition.id, ...model.ancestors.keys()]),
    ...homed.keys(),
  ];
  const keys = [...new Set(lockedIds.map((id) => lockKeyFromId(id)))].sort((a, b) => a - b);
  for (const key of keys) {
    await acquireXactLockShared(trx, LOCK_NAMESPACE.model, key);
  }
  const expected = new Map<string, number>();
  for (const model of models) {
    expected.set(model.definition.id, model.version);
    // A parent change reshapes this model without moving its own version (plan polymorphic-types).
    for (const [id, ancestor] of model.ancestors) {
      expected.set(id, ancestor.version);
    }
    for (const [id, component] of model.components) {
      expected.set(id, component.version);
    }
  }
  const active = await contentGuardsRepository.findActiveVersions([...expected.keys()], siteId, trx);
  if (active.length !== expected.size || active.some((row) => expected.get(row.model_id) !== row.version)) {
    throw schemaChanged();
  }
  // A home moved or cleared before the lock was granted: what the request validated against is gone.
  if (homed.size > 0) {
    const homes = await contentGuardsRepository.findHomes([...homed.keys()], trx);
    if (homes.length !== homed.size || homes.some((row) => homed.get(row.id) !== row.home_site_id)) {
      throw schemaChanged();
    }
  }
};

/** The homed roots the models' relations may target whose home is not `siteId`, with their homes. */
const homedTargetsElsewhere = (models: readonly ContentModel[], siteId: string): Map<string, string> =>
  new Map(models.flatMap((model) => [...(model.homedTargets ?? [])].filter(([, home]) => home !== siteId)));

/**
 * Step 3: holds the locale rows FOR SHARE, so a locale cannot be deleted under the write. Returns the first
 * code that does not exist (the caller reports it), or undefined.
 */
export const lockWriteLocales = async (
  trx: Transaction<DB>,
  locales: readonly string[],
): Promise<string | undefined> => {
  const unique = [...new Set(locales)];
  const present = await contentGuardsRepository.lockLocales(unique, trx);
  return unique.find((code) => !present.includes(code));
};

/**
 * Every entry write is one transaction under the transitional write policy (ADR 0002):
 * 1. the shared advisory locks of the model and its ancestors (the same keys the planner's activation takes
 *    exclusively, so an activation waits for in-flight writes and blocks new ones while it re-checks and
 *    flips the pointer);
 * 2. a re-check that the model, its ancestors and every component it embeds are still at the versions this
 *    request validated against, and still in the site's view (an activation or scope change that committed
 *    before the lock was granted is detected here);
 * 3. the target locale rows held FOR SHARE, so a locale cannot be deleted under the write.
 * Component activations lock every dependent model, so the model's own key covers them too.
 * Scheduled and release publications (publishing/publicationBatch.ts) apply the same guard to several models.
 */
export const runEntryWrite = async <T>(
  database: Database,
  model: ContentModel,
  siteId: string,
  locales: readonly string[],
  write: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> => {
  const attempt = () =>
    database.transaction().execute(async (trx) => {
      await guardEntryWrite(trx, model, siteId, locales);
      return write(trx);
    });
  const first = await trackWriteAttempt(attempt);
  if (first.ok) {
    return first.value;
  }
  // A deadlock rolled the whole transaction back: run it once more, and a second loss is the caller's 409
  // `LOCK_CONFLICT`. Everything the write does is in the transaction (outbox events included), except what a
  // project's `before*` hook may do outside it, so a write a `before*` hook ran in is not run again.
  if (!isDeadlock(first.error) || first.beforeHookRan) {
    throw first.error;
  }
  return attempt();
};

/** Steps 1–3 of `runEntryWrite` inside a transaction the caller holds (writes composed with other work). */
export const guardEntryWrite = async (
  trx: Transaction<DB>,
  model: ContentModel,
  siteId: string,
  locales: readonly string[],
): Promise<void> => {
  await guardModelVersions(trx, [model], siteId);
  const missing = await lockWriteLocales(trx, locales);
  if (missing !== undefined) {
    throw unknownLocale(missing);
  }
};
