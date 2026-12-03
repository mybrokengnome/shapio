import { SHARED_ENTRIES_FAN_OUT_JOB } from '../../constants/sharedEntries.js';
import type { Database } from '../../db/index.js';
import { runSharedEntriesFanOut, type FanOutForce } from '../../services/sharedEntriesFanOut.js';
import { PermanentJobError, type JobHandler } from '../types.js';

/** `force`: a forced run (`queueForcedFanOut`); absent on the runs `publications.nextSeq` queues. */
export type SharedEntriesFanOutPayload = { homeSiteId: string; force?: FanOutForce };

const parsePayload = (payload: unknown): { homeSiteId: string; force: FanOutForce | null } => {
  const value = (payload ?? {}) as Partial<SharedEntriesFanOutPayload>;
  if (typeof value.homeSiteId !== 'string' || value.homeSiteId === '') {
    throw new PermanentJobError('The fan-out job names no home workspace');
  }
  const force = value.force;
  if (force !== undefined && (typeof force !== 'object' || !Number.isSafeInteger(force.schemaVersion))) {
    throw new PermanentJobError('The fan-out job carries an invalid force');
  }
  return { homeSiteId: value.homeSiteId, force: force ?? null };
};

/**
 * `sharedEntries.fanOut` (plan shared-content, D3): gives every other workspace a snapshot number linked to the
 * home's latest one after the home's shared entries changed. Queued by `publications.nextSeq` on a home (at
 * most one pending per home; a run links to the latest number, so a burst coalesces), and forced by a home
 * change or a new workspace. Idempotent under
 * retries and concurrent runs (`services/sharedEntriesFanOut.ts`).
 */
export const createSharedEntriesFanOutHandler =
  (db: Database): JobHandler =>
  async (context) => {
    const { homeSiteId, force } = parsePayload(context.payload);
    const result = await runSharedEntriesFanOut(db, homeSiteId, { force, log: context.log });
    if (result.outcome === 'linked') {
      context.log.info(
        { homeSiteId, homeSeq: result.homeSeq, linked: result.linked.length, forced: force !== null },
        'shared entries linked in the other workspaces',
      );
    }
    return result;
  };

export const createSharedEntriesJobHandlers = (deps: { db: Database }): Array<[string, JobHandler]> => [
  [SHARED_ENTRIES_FAN_OUT_JOB, createSharedEntriesFanOutHandler(deps.db)],
];
