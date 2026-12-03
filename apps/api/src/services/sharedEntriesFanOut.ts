import { isModelDefinition } from '@shapio/schema';
import type { FastifyBaseLogger } from 'fastify';
import { NoResultError, type Transaction } from 'kysely';
import { JOB_PRIORITY } from '../constants/jobPriorities.js';
import { SHARED_ENTRIES_CHANGED_EVENT, SHARED_ENTRIES_FAN_OUT_JOB } from '../constants/sharedEntries.js';
import { modelRouteOf } from '../content/model.js';
import type { Database } from '../db/index.js';
import type { DB } from '../db/types.js';
import { writeOutboxEvent } from '../jobs/outbox.js';
import * as jobsRepository from '../repositories/jobs.js';
import * as publicationsRepository from '../repositories/publications.js';
import * as schemaModelsRepository from '../repositories/schemaModels.js';
import * as schemaVersionsRepository from '../repositories/schemaVersions.js';
import * as sharedEntriesRepository from '../repositories/sharedEntries.js';
import * as sitesRepository from '../repositories/sites.js';
import * as snapshotDiffRepository from '../repositories/snapshotDiff.js';
import { loadSnapshot } from '../schema/loadSnapshot.js';
import type { NetworkSchema } from '../schema/snapshot.js';

/**
 * The shared-entries fan-out: after a home workspace took snapshot numbers, every
 * other workspace gets a new number of its own that records the home number it reads shared entries at
 * (`shared_content_links`), and a `shared_entries.changed` event, so its builds learn that shared entries
 * changed and its pinned reads stay exact.
 *
 * One run links every reader to the home's latest committed number M:
 * 1. Nothing to do when the state's `linked_seq` L is at M already, unless the run is forced.
 * 2. When no live period of the home's homed models opened or closed in (L, M] and the run is not forced, the
 *    state moves to M and nobody gets a number: the home's other publishes never number anyone.
 * 3. Otherwise each other workspace W, in ID order, in its own transaction: take W's number (`nextSeq`, which
 *    locks W's sequence row until the transaction commits; that transaction locks no other workspace's
 *    sequence row, and reads the homes' numbers without a lock), then, read under that lock, skip W when
 *    it is linked to M or later already (another run got there; the number rolls back, numbers are never
 *    reserved). A forced run also needs W's previous number to have been taken at the force's schema version
 *    or later (so W reads through the changed home), else W gets a number even when its link is at M.
 *    Otherwise the link and the event are written with the number.
 * 4. The state moves to M (never backwards). A number the home took after the run read M queues the next run
 *    (at most one pending job per home, `publications.queueFanOutJob`). A workspace that homes nothing any more
 *    loses its state.
 *
 * Forcing lives in the job, not in the state: a forced job (`queueForcedFanOut`) carries the schema version
 * of the change that forced it, and is done when its run completes, so an unrelated schema change never
 * leaves a force behind and a retried forced job is still forced. Retried and concurrent runs are
 * idempotent: step 3's check is made under W's sequence lock, and links only move forward.
 */

/** A forced run: link readers whose snapshot predates `schemaVersion` even if no shared entry changed. */
export type FanOutForce = {
  schemaVersion: number;
  /** Only these readers (a new workspace); absent: every other workspace. */
  readers?: readonly string[];
};

type FanOutOptions = { now?: Date; force?: FanOutForce | null; log?: FastifyBaseLogger };

type FanOutResult =
  /** The workspace is no home (any longer). */
  | { outcome: 'notHome' }
  /** Every reader was linked to the home's latest number already. */
  | { outcome: 'upToDate'; homeSeq: number }
  /** No shared entry changed since the last run: nobody was numbered. */
  | { outcome: 'unchanged'; homeSeq: number }
  | { outcome: 'linked'; homeSeq: number; linked: Array<{ siteId: string; seq: number }>; skipped: number };

type ModelRef = { modelKey: string; routeKey: string };

type FanOutRun = {
  homeSiteId: string;
  homeKey: string;
  homeSeq: number;
  force: FanOutForce | null;
  /** Every model this home holds now. */
  homedModelIds: readonly string[];
  /** The models the event names. */
  modelIds: readonly string[];
  network: NetworkSchema;
  now: Date;
  log: FastifyBaseLogger | undefined;
};

/** Thrown inside a reader's transaction to roll its number back when it is linked already. */
class AlreadyLinked extends Error {}

/** The last network schema a run loaded, reused while the global version stays the same. */
let cachedSchema: NetworkSchema | undefined;

const schemaFor = async (db: Database): Promise<NetworkSchema> => {
  const version = await schemaVersionsRepository.getSchemaVersion(db);
  if (cachedSchema?.version !== version) {
    cachedSchema = await loadSnapshot(db);
  }
  return cachedSchema;
};

/** The models in the run, as W's view names them (homed types are shared, so every view has them). */
const modelRefsFor = (run: FanOutRun, siteId: string): ModelRef[] => {
  const view = run.network.forSite(siteId);
  return run.modelIds.flatMap((modelId) => {
    const definition = view.byId.get(modelId)?.definition;
    return definition && isModelDefinition(definition)
      ? [{ modelKey: definition.apiKey, routeKey: modelRouteOf(view, definition).key }]
      : [];
  });
};

/**
 * Whether W already reads the home as it is at `run.homeSeq` (made under W's sequence lock): linked to it or
 * later. A forced run also counts a link to an earlier home number after which no shared entry changed, and
 * needs W's previous number to have been taken at the force's schema version or later (so W reads through the
 * changed home).
 */
const isLinked = async (trx: Transaction<DB>, run: FanOutRun, siteId: string, seq: number) => {
  const latest = await sharedEntriesRepository.findLatestHomeSeq(siteId, run.homeSiteId, trx);
  if (latest === null) {
    return false;
  }
  if (!run.force) {
    return latest >= run.homeSeq;
  }
  if (
    latest < run.homeSeq &&
    (
      await publicationsRepository.findModelsChangedBetween(
        run.homeSiteId,
        run.homedModelIds,
        latest,
        run.homeSeq,
        trx,
      )
    ).length > 0
  ) {
    return false;
  }
  const previous = (await snapshotDiffRepository.schemaVersionsAt(siteId, [seq - 1], trx)).get(seq - 1);
  return previous !== undefined && previous !== null && previous >= run.force.schemaVersion;
};

/**
 * The home number W's new number reads the home at: a link `nextSeq` wrote already (W had none to this home;
 * it is at the home's committed number), or a new one at `run.homeSeq`. Undefined: W was linked already.
 */
const linkNumber = async (trx: Transaction<DB>, run: FanOutRun, siteId: string, seq: number) => {
  const own = (await sharedEntriesRepository.findLinksOfSnapshots(siteId, [seq], trx)).find(
    (link) => link.homeSiteId === run.homeSiteId,
  );
  if (own) {
    return own.homeSeq;
  }
  if (await isLinked(trx, run, siteId, seq)) {
    return undefined;
  }
  await sharedEntriesRepository.insertLink(
    { siteId, seq, homeSiteId: run.homeSiteId, homeSeq: run.homeSeq },
    trx,
  );
  return run.homeSeq;
};

/** One reader's transaction: its number, the link, and the event; undefined when it was linked already. */
const linkReader = async (db: Database, run: FanOutRun, siteId: string): Promise<number | undefined> => {
  try {
    return await db.transaction().execute(async (trx) => {
      const seq = await publicationsRepository.nextSeq(trx, siteId, {
        source: 'shared',
        actor: { type: 'system', id: null },
      });
      const homeSeq = await linkNumber(trx, run, siteId, seq);
      if (homeSeq === undefined) {
        throw new AlreadyLinked();
      }
      await writeOutboxEvent(trx, {
        type: SHARED_ENTRIES_CHANGED_EVENT,
        aggregateType: 'site',
        aggregateId: siteId,
        payload: {
          home: { id: run.homeSiteId, key: run.homeKey },
          homeSnapshot: homeSeq,
          snapshot: seq,
          models: modelRefsFor(run, siteId),
        },
        siteId,
      });
      return seq;
    });
  } catch (error) {
    if (error instanceof AlreadyLinked) {
      return undefined;
    }
    if (error instanceof NoResultError) {
      // `nextSeq` found no sequence row: the workspace was deleted after the run listed it.
      run.log?.info(
        { homeSiteId: run.homeSiteId, siteId },
        'shared entries fan-out skipped a workspace deleted during the run',
      );
      return undefined;
    }
    throw error;
  }
};

type FinishInput = { homeSiteId: string; homeSeq: number; now: Date };

/**
 * Moves the state to `homeSeq` (never backwards) and clears the legacy `force` flag. Under the state's lock:
 * a number the home took after the run read `homeSeq` (its `requestFanOut` waited for this lock or came
 * before) queues the next run, and a workspace no live definition has as home any more loses its state (a
 * home set again meanwhile waits on the same lock in `ensureFanOutState`, so it is never dropped under it).
 */
const finish = async (db: Database, run: FinishInput) =>
  db.transaction().execute(async (trx) => {
    const state = await sharedEntriesRepository.lockFanOutState(run.homeSiteId, trx);
    if (!state) {
      return;
    }
    if ((await schemaModelsRepository.countHomedDefinitions(run.homeSiteId, trx)) === 0) {
      await sharedEntriesRepository.deleteFanOutState(run.homeSiteId, trx);
      return;
    }
    const linkedSeq = Math.max(state.linkedSeq, run.homeSeq);
    await sharedEntriesRepository.markLinked(run.homeSiteId, linkedSeq, run.now, trx);
    if (state.requestedSeq > linkedSeq) {
      await publicationsRepository.queueFanOutJob(trx, run.homeSiteId, linkedSeq);
    }
  });

/** Every model (child kinds included) whose entries live in this home now. */
const homedModelsOf = (network: NetworkSchema, homeSiteId: string): string[] =>
  [...network.homedModelIds].filter((modelId) => network.homeOf(modelId) === homeSiteId);

/** The readers of a run: every other workspace (or the forced ones that still exist), in ID order. */
const readersOf = (sites: ReadonlyArray<{ id: string }>, homeSiteId: string, force: FanOutForce | null) => {
  const only = force?.readers ? new Set(force.readers) : undefined;
  return sites
    .map((site) => site.id)
    .filter((id) => id !== homeSiteId && (only === undefined || only.has(id)))
    .sort();
};

/** Runs the fan-out for one home (the `sharedEntries.fanOut` job). */
export const runSharedEntriesFanOut = async (
  db: Database,
  homeSiteId: string,
  options: FanOutOptions = {},
): Promise<FanOutResult> => {
  const now = options.now ?? new Date();
  const stored = await sharedEntriesRepository.findFanOutState(homeSiteId, db);
  if (!stored && !options.force) {
    return { outcome: 'notHome' };
  }
  const homeSeq = await publicationsRepository.currentSeq(homeSiteId, db);
  // A forced run of a former home whose state is gone still numbers the readers (its home was cleared).
  const state = stored ?? { linkedSeq: homeSeq, force: false };
  const network = await schemaFor(db);
  // The legacy flag (nothing sets it any more) forces at the version the run reads.
  const force = options.force ?? (state.force ? { schemaVersion: network.version } : null);
  if (homeSeq <= state.linkedSeq && !force) {
    return { outcome: 'upToDate', homeSeq: state.linkedSeq };
  }
  const homed = homedModelsOf(network, homeSiteId);
  const changed = await publicationsRepository.findModelsChangedBetween(
    homeSiteId,
    homed,
    state.linkedSeq,
    homeSeq,
    db,
  );
  if (changed.length === 0 && !force) {
    await finish(db, { homeSiteId, homeSeq, now });
    return { outcome: 'unchanged', homeSeq };
  }
  const sites = await sitesRepository.list(db);
  const run: FanOutRun = {
    homeSiteId,
    homeKey: sites.find((site) => site.id === homeSiteId)?.key ?? '',
    homeSeq,
    force,
    homedModelIds: homed,
    // A forced run names every model the home holds now: their source changed even where no entry did.
    modelIds: force ? [...new Set([...homed, ...changed])] : changed,
    network,
    now,
    log: options.log,
  };
  const readers = readersOf(sites, homeSiteId, force);
  const linked: Array<{ siteId: string; seq: number }> = [];
  for (const siteId of readers) {
    const seq = await linkReader(db, run, siteId);
    if (seq !== undefined) {
      linked.push({ siteId, seq });
    }
  }
  // A run limited to some readers leaves the others' progress (the state) as it was.
  if (!force?.readers) {
    await finish(db, { homeSiteId, homeSeq, now });
  }
  return { outcome: 'linked', homeSeq, linked, skipped: readers.length - linked.length };
};

/**
 * Queues a forced fan-out of a home in the caller's transaction: every reader (or only `readers`) whose
 * snapshot predates the current schema version gets a number linked to the home, whatever changed (a home was
 * set, moved, or cleared; a workspace was created). Call it after the change's
 * schema version bump and, for a new home, after `sharedEntriesRepository.ensureFanOutState`. The job carries
 * the force, so it stays forced across retries and is done when it completes.
 */
export const queueForcedFanOut = async (
  trx: Transaction<DB>,
  homeSiteId: string,
  now: Date,
  options: { readers?: readonly string[] } = {},
) => {
  const force: FanOutForce = {
    schemaVersion: await schemaVersionsRepository.getSchemaVersion(trx),
    ...(options.readers ? { readers: [...options.readers] } : {}),
  };
  await jobsRepository.insertIdempotent(
    {
      type: SHARED_ENTRIES_FAN_OUT_JOB,
      payload: JSON.stringify({ homeSiteId, force }),
      priority: JOB_PRIORITY.normal,
      run_at: now,
    },
    trx,
  );
};

/**
 * A workspace was created (in its transaction, after its sequence row): when homes exist, its first number
 * links every home at the home's committed number (`publications.nextSeq`), so it reads shared entries from
 * its first snapshot on, and a forced fan-out to it alone links it again if a home published while it was
 * being created.
 */
export const linkNewWorkspace = async (trx: Transaction<DB>, siteId: string, now: Date) => {
  const homes = await sharedEntriesRepository.listFanOutHomes(trx);
  if (homes.length === 0) {
    return;
  }
  await publicationsRepository.nextSeq(trx, siteId, {
    source: 'shared',
    actor: { type: 'system', id: null },
  });
  for (const { homeSiteId } of homes) {
    await queueForcedFanOut(trx, homeSiteId, now, { readers: [siteId] });
  }
};
