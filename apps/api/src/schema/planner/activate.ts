import {
  categoryOfKind,
  findReferencingDefinitions,
  hashDefinition,
  type SchemaDefinition,
  type ValidationIssue,
} from '@shapio/schema';
import type { Transaction } from 'kysely';
import type { Database } from '../../db/index.js';
import { isUniqueViolation } from '../../db/sql/errors.js';
import type { DB } from '../../db/types.js';
import { writeOutboxEvent } from '../../jobs/outbox.js';
import type { PermissionEvaluator, Principal } from '../../permissions/types.js';
import {
  createSeqAllocator,
  type SeqAllocator,
  type SnapshotSource,
} from '../../repositories/publications.js';
import * as relationEdgeCountsRepository from '../../repositories/relationEdgeCounts.js';
import * as schemaActivationsRepository from '../../repositories/schemaActivations.js';
import type { NewSchemaActivation } from '../../repositories/schemaActivations.js';
import * as schemaChangeJobsRepository from '../../repositories/schemaChangeJobs.js';
import * as schemaModelsRepository from '../../repositories/schemaModels.js';
import * as schemaVersionsRepository from '../../repositories/schemaVersions.js';
import * as sharedEntriesRepository from '../../repositories/sharedEntries.js';
import { recordAudit } from '../../services/audit.js';
import { seesEverySite } from '../../services/networkScope.js';
import { queueForcedFanOut } from '../../services/sharedEntriesFanOut.js';
import {
  apiKeyTaken,
  homeChangeUnattended,
  schemaChangeInProgress,
  schemaInvalid,
  schemaVersionConflict,
} from '../errors.js';
import { publishSchemaChanged } from '../notify.js';
import { homeIssues, validateScoped, type ScopedDefinition } from '../scopedValidation.js';
import { loadSiteKeys } from '../siteKeys.js';
import { readStoredDefinition } from '../storedDefinition.js';
import { actorColumns } from './actor.js';
import type { ActivationContext } from './contentPorts.js';
import type { ChangeResult } from './gaps.js';
import {
  assertHomeChangesAllowed,
  assertMayChangeHomes,
  changesWithEntries,
  homeChangesOf,
  homesTouchedBy,
  type HomeChange,
} from './homes.js';
import { lockForActivation } from './locks.js';
import { scopeOfPlan, type ChangePlan } from './plan.js';
import { enqueueFollowUps } from './prerequisites.js';
import { relationValueIssues } from './relationValues.js';

export type ActivationItem = {
  plan: ChangePlan;
  /** The proposed definition; null deletes it. */
  after: SchemaDefinition | null;
  /** Active per-model version the caller saw (null: the definition must not be active). */
  expectedVersion: number | null;
  /** Activating a change whose revision was written when it was requested (prerequisite path). */
  pending?: { changeJobId: string; revisionId: string | null; version: number | null };
  /**
   * The watermark re-check and the content rewrite (ADR 0002 pipeline); runs under the exclusive locks
   * before the pointer flips and throws to abort the activation.
   */
  recheck?: (trx: Transaction<DB>, activation: ActivationContext) => Promise<ChangeResult | undefined>;
  /**
   * The change moves the definition to `plan.siteId` (the scope change, services/schemaScope.ts). Without
   * it, an existing definition must already be in that scope: nothing else ever changes a scope.
   */
  moveScope?: boolean;
  /**
   * The change sets or clears the home workspace of a type's entries (services/schemaHome.ts, plan
   * shared-content D1), given on the family root only. Without it, the stored home is kept.
   */
  moveHome?: { homeSiteId: string | null };
};

/** Runs inside the activation transaction after the pointers flipped (a change set publishes its entries). */
export type AfterFlip = (
  trx: Transaction<DB>,
  flipped: { schemaVersion: number; results: readonly ActivationResult[]; activation: ActivationContext },
) => Promise<void>;

export type ActivationRequest = {
  items: readonly ActivationItem[];
  actor: Principal;
  /**
   * Decides whether `actor` may move entries between homes (plan shared-content, D1): read and publish of the
   * type in the workspace concerned. Without it, only the system may make a change that moves any model's
   * entries to, from, or between homes.
   */
  permissions?: PermissionEvaluator;
  requestId?: string;
  ip?: string;
  now?: Date;
  afterFlip?: AfterFlip;
} & (
  | {
      /** The change set shipping this activation (publication ledger, audit). */
      changeSetId: string;
      /**
       * The change set's site (the origin of the activation). Content converted on other sites takes a
       * number on each of them (`source: 'conversion'`, naming the change set).
       */
      siteId: string;
    }
  /** Without a change set there is no origin: every affected site's number is a `schema` snapshot. */
  | { changeSetId?: undefined; siteId?: undefined }
);

/** A request without its items; distributes over the union, so a change set still names its site. */
type ActivationOptions = ActivationRequest extends infer Request
  ? Request extends unknown
    ? Omit<Request, 'items'>
    : never
  : never;

export type ActivationResult = {
  definitionId: string;
  /** New per-model version; null after a delete. */
  version: number | null;
  revisionId: string | null;
  schemaVersion: number;
  /** What the change left to do (entries without a value for a field it made required); absent when nothing. */
  outcome?: ChangeResult;
};

const referenceIssues = (
  active: readonly SchemaDefinition[],
  deletedIds: ReadonlySet<string>,
): ValidationIssue[] =>
  [...deletedIds].flatMap((id) =>
    findReferencingDefinitions(active, id)
      .filter((referrer) => !deletedIds.has(referrer.id))
      .map((referrer) => ({
        path: '',
        code: 'REFERENCED_DEFINITION' as const,
        message: `"${referrer.apiKey}" still references a definition being deleted`,
        definitionId: referrer.id,
      })),
  );

const scopeMismatch = (definitionId: string) =>
  schemaInvalid([
    {
      path: '',
      code: 'INVALID_STRUCTURE',
      message: 'the definition belongs to another scope than the change names; change its scope explicitly',
      definitionId,
    },
  ]);

/**
 * Checks made under the locks: the version guards, one change at a time, every view the changes touch still
 * valid (plan site-schema: a site change its site's view, a shared change or a scope change every view), and
 * every model whose entries would live somewhere else (a home set, moved, or cleared, or a kind moved into or
 * out of a homed family) free to move (plan shared-content, D1). `actor`: the caller, for the per-workspace
 * detail of `HOME_IN_USE` (totals only without it). Returns the active revision of each item and the home
 * changes.
 */
const verifyUnderLock = async (
  trx: Transaction<DB>,
  items: readonly ActivationItem[],
  caller?: { actor: Principal; permissions?: PermissionEvaluator | undefined },
): Promise<{ pointers: Map<string, string | null>; homeChanges: HomeChange[] }> => {
  const pointers = new Map<string, string | null>();
  const rows = await schemaModelsRepository.findActiveDefinitions(trx);
  const scopeById = new Map(rows.map((row) => [row.modelId, row.siteId]));
  // An item's stored home: an active definition's, or a deleted one's that is being restored.
  const homeById = new Map(rows.map((row) => [row.modelId, row.homeSiteId]));
  const known = new Set(rows.map((row) => row.modelId));
  const touchedScopes: Array<string | null> = [];
  for (const { plan, expectedVersion, pending, moveScope } of items) {
    const pointer = await schemaModelsRepository.findActivePointer(plan.definitionId, trx);
    const currentVersion = pointer?.version ?? null;
    if (currentVersion !== expectedVersion) {
      throw schemaVersionConflict(expectedVersion, currentVersion);
    }
    const inFlight = await schemaChangeJobsRepository.findInFlight(
      { type: 'model', id: plan.definitionId },
      trx,
    );
    if (inFlight && inFlight.id !== pending?.changeJobId) {
      throw schemaChangeInProgress(inFlight.id);
    }
    const scope = scopeOfPlan(plan);
    const model = await schemaModelsRepository.findModelById(plan.definitionId, trx);
    if (model) {
      known.add(model.id);
      homeById.set(model.id, model.home_site_id);
    }
    const currentScope = model ? model.site_id : scope;
    if (currentScope !== scope && !moveScope) {
      throw scopeMismatch(plan.definitionId);
    }
    touchedScopes.push(scope, currentScope);
    pointers.set(plan.definitionId, pointer?.revision_id ?? null);
  }
  const active: ScopedDefinition[] = rows.map((row) => ({
    definition: readStoredDefinition(row.definition),
    siteId: scopeById.get(row.modelId) ?? null,
    homeSiteId: row.homeSiteId,
  }));
  const touched = new Set(items.map((item) => item.plan.definitionId));
  const deleted = new Set(items.filter((item) => !item.after).map((item) => item.plan.definitionId));
  const proposed: ScopedDefinition[] = [
    ...active.filter((entry) => !touched.has(entry.definition.id)),
    ...items.flatMap((item) =>
      item.after
        ? [
            {
              definition: item.after,
              siteId: scopeOfPlan(item.plan),
              homeSiteId: item.moveHome
                ? item.moveHome.homeSiteId
                : (homeById.get(item.plan.definitionId) ?? null),
            },
          ]
        : [],
    ),
  ];
  const issues = [
    ...validateScoped(proposed, touchedScopes, { siteKeys: await loadSiteKeys(trx) }),
    ...referenceIssues(
      proposed.map((entry) => entry.definition),
      deleted,
    ),
    // A homed type stays a shared root collection or singleton, whatever changed it (plan shared-content D1).
    ...homeIssues(proposed.filter((entry) => touched.has(entry.definition.id))),
  ];
  if (issues.length > 0) {
    throw schemaInvalid(issues);
  }
  // Under the lock, so no change can strand relation values between the check and the flip (plan interfaces).
  const stranded = await relationValueIssues(
    active.map((entry) => entry.definition),
    proposed.map((entry) => entry.definition),
    (query) => relationEdgeCountsRepository.countReferringEntries(query, trx),
  );
  if (stranded.length > 0) {
    throw schemaInvalid(stranded);
  }
  const siteKeys = await loadSiteKeys(trx);
  const homeChanges = homeChangesOf(active, proposed, (modelId) => !known.has(modelId));
  const moving = homeChanges.filter((change) => !deleted.has(change.modelId));
  const report = { siteKeys, detailed: caller ? seesEverySite(caller.actor) : false };
  if (caller) {
    // Publishing a type's entries to every workspace, or withdrawing them, needs the caller's rights there;
    // checked before any count, so a caller without them learns nothing about the entries. Deleting a
    // definition is the schema's own right.
    await assertMayChangeHomes(caller.actor, caller.permissions, moving, trx);
    await assertHomeChangesAllowed(trx, homeChanges, report, deleted);
  } else {
    // Requested now, activated later by a job. Entries in another workspace refuse it as on every path
    // (totals only: no caller to show detail to). Entries anywhere refuse it too: the job converts them in
    // the background and cannot check the requester's rights in the home then. A model with no entries
    // moves nothing, so it may change families this way.
    await assertHomeChangesAllowed(trx, homeChanges, report, deleted);
    if ((await changesWithEntries(moving, trx)).length > 0) {
      throw homeChangeUnattended('deferred');
    }
  }
  return { pointers, homeChanges };
};

/**
 * `verifyUnderLock` for changes that are only requested now (their job activates them later). A change that
 * would move any model's entries to, from, or between homes is refused: the job cannot check the requester's
 * rights in the home when it activates.
 */
export const verifyChangesUnderLock = async (trx: Transaction<DB>, items: readonly ActivationItem[]) =>
  (await verifyUnderLock(trx, items)).pointers;

const writeRevisionAndPointer = async (
  trx: Transaction<DB>,
  item: ActivationItem & { after: SchemaDefinition },
  context: { actor: Principal; parentRevisionId: string | null; schemaVersion: number; now: Date },
) => {
  const { after, pending } = item;
  let revision =
    pending?.revisionId && pending.version !== null
      ? { id: pending.revisionId, version: pending.version }
      : undefined;
  if (!revision) {
    const existing = await schemaModelsRepository.findModelById(after.id, trx);
    if (!existing) {
      await schemaModelsRepository.insertModel(
        { id: after.id, kind: after.kind, apiKey: after.apiKey, siteId: scopeOfPlan(item.plan) },
        trx,
      );
    }
    const latest = await schemaModelsRepository.findLatestRevisionVersion(after.id, trx);
    const by = actorColumns(context.actor);
    revision = await schemaModelsRepository.insertRevision(
      {
        modelId: after.id,
        version: latest + 1,
        definition: after,
        hash: await hashDefinition(after),
        parentRevisionId: context.parentRevisionId,
        createdByType: by.type,
        createdById: by.id,
      },
      trx,
    );
  }
  const { now, schemaVersion } = context;
  await schemaModelsRepository.markModelActive(
    { id: after.id, kind: after.kind, apiKey: after.apiKey, siteId: scopeOfPlan(item.plan), now },
    trx,
  );
  await schemaModelsRepository.upsertActivePointer(
    { modelId: after.id, revisionId: revision.id, version: revision.version, schemaVersion, now },
    trx,
  );
  return revision;
};

const recordActivation = async (
  trx: Transaction<DB>,
  item: ActivationItem,
  result: ActivationResult,
  request: ActivationRequest,
  /** The site whose webhooks and connections hear about it; null (every site) for a shared definition. */
  eventSiteId: string | null,
) => {
  const { plan, after } = item;
  const category = categoryOfKind(plan.kind);
  const metadata = {
    operation: plan.operation,
    apiKey: plan.apiKey,
    fromVersion: item.expectedVersion,
    toVersion: result.version,
    schemaVersion: result.schemaVersion,
    changeJobId: item.pending?.changeJobId ?? null,
    changeSetId: request.changeSetId ?? null,
    breaking: plan.summary.breaking,
    destructive: plan.summary.destructive,
    categories: [...new Set(plan.changes.map((change) => change.category))],
    // Every model whose entries change shape: the model's family, or the models embedding a component.
    affectedModelIds: plan.affectedModelIds,
  };
  await recordAudit(trx, {
    actor: request.actor,
    action: after ? 'schema.activate' : 'schema.delete',
    target: { type: category, id: plan.definitionId },
    metadata,
    ...(request.requestId ? { requestId: request.requestId } : {}),
    ...(request.ip ? { ip: request.ip } : {}),
  });
  await writeOutboxEvent(trx, {
    type: after ? 'schema.activated' : 'schema.deleted',
    // An interface's event stays a `model` event: consumers (the content-health sweep, webhooks, deployments)
    // read `affectedModelIds`, which are its members (plan interfaces).
    aggregateType: category === 'component' ? 'component' : 'model',
    aggregateId: plan.definitionId,
    payload: { ...metadata, siteId: eventSiteId },
    // A site definition's change concerns its site only; a shared one's (or a scope change) every site.
    siteId: eventSiteId,
  });
  await enqueueFollowUps(trx, plan, `${plan.definitionId}:${result.schemaVersion}`);
};

/**
 * Activates (or deletes) one or more definitions atomically (brief §5 step 7). Under the global schema
 * lock and the exclusive locks of every affected model it re-checks each version guard, re-validates the
 * whole resulting schema, runs the watermark re-checks, flips the active pointers, bumps the global schema
 * version once, runs `afterFlip` (a change set's publications), takes the activation's one publication
 * sequence number, and writes audit rows, outbox events, follow-up jobs and the change notification, all in
 * one transaction. If anything fails, everything rolls back and the previous revisions stay active.
 */
export const activateDefinitions = async (
  db: Database,
  request: ActivationRequest,
): Promise<ActivationResult[]> => {
  const now = request.now ?? new Date();
  const { items } = request;
  try {
    return await db.transaction().execute(async (trx) => {
      await lockForActivation(
        trx,
        items.flatMap((item) => [item.plan.definitionId, ...item.plan.affectedModelIds]),
      );
      const { pointers, homeChanges } = await verifyUnderLock(trx, items, {
        actor: request.actor,
        permissions: request.permissions,
      });
      const { activation, finish } = createActivationContext(trx, request);
      const outcomes = new Map<ActivationItem, ChangeResult>();
      for (const item of items) {
        const outcome = await item.recheck?.(trx, activation);
        if (outcome) {
          outcomes.set(item, outcome);
        }
      }
      const schemaVersion = await schemaVersionsRepository.bumpSchemaVersion(trx, now);
      const results: ActivationResult[] = [];
      for (const item of items) {
        const outcome = outcomes.get(item);
        results.push(await flipItem(trx, item, { request, pointers, schemaVersion, now, outcome }));
      }
      await forceFanOutOfHomes(trx, homeChanges, now);
      await request.afterFlip?.(trx, { schemaVersion, results, activation });
      await finish();
      await publishSchemaChanged(trx, schemaVersion);
      return results;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw apiKeyTaken(items.map((item) => item.plan.apiKey).join(', '));
    }
    throw error;
  }
};

/** `activation.seq` of an activation without a change set: it has no origin site, so no number to take. */
const NO_ORIGIN: SeqAllocator = {
  next: () => Promise.reject(new Error('This activation has no origin workspace: it ships no change set')),
  taken: () => undefined,
};

/**
 * An activation that changes live content (converted published heads roll their log rows) or ships a change
 * set is a publication snapshot on every site it changes (sites plan §H: one snapshot per affected site),
 * with the schema version it activated. The ledger row of the change set's own site is `change_set`; other
 * sites' rows are `conversion` and name the change set; without a change set every row is `schema`. Each
 * site's number is taken on first use (a change set's publications, an entry-level conversion) or at the
 * end, under the schema lock, and that site's deferred work then runs with it. Activations are serialized
 * by the schema lock and every other publisher holds one site's sequence row at most, so taking several
 * sites' rows in first-use order cannot deadlock. A metadata-only activation (a label rename) takes no
 * number anywhere: live content and every API response stay exactly as they were (brief §10).
 */
const createActivationContext = (trx: Transaction<DB>, request: ActivationRequest) => {
  const origin = request.changeSetId ? request.siteId : undefined;
  const allocators = new Map<string, SeqAllocator>();
  const deferred = new Map<string, Array<(seq: number) => Promise<void>>>();
  const sourceFor = (siteId: string): SnapshotSource => {
    if (!request.changeSetId) {
      return 'schema';
    }
    return siteId === origin ? 'change_set' : 'conversion';
  };
  const seqFor = (siteId: string): SeqAllocator => {
    let allocator = allocators.get(siteId);
    if (!allocator) {
      allocator = createSeqAllocator(trx, siteId, {
        source: sourceFor(siteId),
        changeSetId: request.changeSetId ?? null,
        actor: actorColumns(request.actor),
      });
      allocators.set(siteId, allocator);
    }
    return allocator;
  };
  const activation: ActivationContext = {
    seq: origin === undefined ? NO_ORIGIN : seqFor(origin),
    seqFor,
    atSeq: (siteId, work) => {
      deferred.set(siteId, [...(deferred.get(siteId) ?? []), work]);
    },
  };
  const finish = async () => {
    const sites = new Set([
      ...deferred.keys(),
      ...[...allocators].filter(([, allocator]) => allocator.taken() !== undefined).map(([siteId]) => siteId),
      ...(origin === undefined ? [] : [origin]),
    ]);
    for (const siteId of [...sites].sort()) {
      const seq = await seqFor(siteId).next();
      for (const work of deferred.get(siteId) ?? []) {
        await work(seq);
      }
    }
  };
  return { activation, finish };
};

/**
 * Every reading workspace takes a new number whose snapshot reflects where the moved models' entries now
 * live (plan shared-content, D3): a forced fan-out of each home the change touched, new and former. A new
 * home starts its fan-out state; the run of a workspace that is no longer any type's home drops its state
 * afterwards (services/sharedEntriesFanOut.ts).
 */
const forceFanOutOfHomes = async (trx: Transaction<DB>, changes: readonly HomeChange[], now: Date) => {
  const targets = new Set(changes.flatMap((change) => (change.to === null ? [] : [change.to])));
  for (const home of homesTouchedBy(changes)) {
    if (targets.has(home)) {
      await sharedEntriesRepository.ensureFanOutState(home, trx);
    }
    await queueForcedFanOut(trx, home, now);
  }
};

/**
 * Writes the activation's history row. The global version was just bumped under the schema lock, so a row
 * at it cannot exist; if one does, it is an internal error, never the "API ID taken" every other unique
 * violation of an activation means.
 */
const recordHistory = async (trx: Transaction<DB>, row: NewSchemaActivation) => {
  try {
    await schemaActivationsRepository.insert(row, trx);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new Error(
        `Activation history already has a row for definition ${row.modelId} at schema version ${row.schemaVersion}`,
        { cause: error },
      );
    }
    throw error;
  }
};

const flipItem = async (
  trx: Transaction<DB>,
  item: ActivationItem,
  context: {
    request: ActivationRequest;
    pointers: ReadonlyMap<string, string | null>;
    schemaVersion: number;
    now: Date;
    outcome?: ChangeResult;
  },
): Promise<ActivationResult> => {
  const { request, pointers, schemaVersion, now, outcome } = context;
  const { plan, after } = item;
  const previous = await schemaModelsRepository.findModelById(plan.definitionId, trx);
  const previousScope = previous?.site_id;
  const scope = scopeOfPlan(plan);
  const eventSiteId = previousScope === undefined || previousScope === scope ? scope : null;
  let revision: { id: string; version: number } | undefined;
  if (after) {
    const parentRevisionId = pointers.get(plan.definitionId) ?? null;
    revision = await writeRevisionAndPointer(
      trx,
      { ...item, after },
      { actor: request.actor, parentRevisionId, schemaVersion, now },
    );
  } else {
    await schemaModelsRepository.softDeleteModel(plan.definitionId, now, trx);
    await schemaModelsRepository.deleteActivePointer(plan.definitionId, trx);
  }
  if (item.moveHome) {
    // Before the history row, which copies it.
    await schemaModelsRepository.setHome(
      { id: plan.definitionId, homeSiteId: item.moveHome.homeSiteId, now },
      trx,
    );
  }
  // Activation history (plan schema-lenses): every flip, scope changes and deletes included; the home is the
  // model's stored one, so a home change above is in it.
  await recordHistory(trx, {
    modelId: plan.definitionId,
    schemaVersion,
    siteId: scope,
    revisionId: revision?.id ?? null,
    createdAt: now,
  });
  if (item.pending) {
    await schemaChangeJobsRepository.finish(
      item.pending.changeJobId,
      { status: 'activated', now, ...(outcome ? { outcome } : {}) },
      trx,
    );
  }
  const result: ActivationResult = {
    definitionId: plan.definitionId,
    version: revision?.version ?? null,
    revisionId: revision?.id ?? null,
    schemaVersion,
    ...(outcome ? { outcome } : {}),
  };
  await recordActivation(trx, item, result, request, eventSiteId);
  return result;
};

export const activateDefinition = async (
  db: Database,
  item: ActivationItem,
  request: ActivationOptions,
): Promise<ActivationResult> => {
  const [result] = await activateDefinitions(db, { ...request, items: [item] });
  return result as ActivationResult;
};
