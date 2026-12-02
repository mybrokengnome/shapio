import type { Insertable, Kysely, Selectable, Transaction, Updateable } from 'kysely';
import { ACTIVE_PROMOTION_STATUSES, type PromotionStatus } from '../constants/promotion.js';
import type { PromotionMediaWritten, PromotionOverwrite } from '../content/promotion/format.js';
import { db } from '../db/index.js';
import type { DB, Promotions } from '../db/types.js';

type Executor = Kysely<DB> | Transaction<DB>;

/**
 * Pulls (plan promotion): one row per pull of an upstream change set, the `changeSet.pull` job's checkpoint.
 * JSON columns (`overwrite`, `plan`, `error`, `media_written`) are read back through the checks in
 * `content/promotion/format.ts`, never trusted as typed.
 */
export type PromotionRow = Selectable<Promotions>;

/** The JSON columns, typed; written as JSON text (the convention for every dialect). */
type PromotionJson = {
  overwrite?: readonly PromotionOverwrite[];
  /** The dry-run plan (`content/promotion/plan.ts`); null: none yet. */
  plan?: unknown;
  /** `{ code, message, details? }`, message plain text capped at `PROMOTION_ERROR_TEXT_LIMIT`; null: none. */
  error?: unknown;
  media_written?: PromotionMediaWritten;
};

type JsonColumn = keyof PromotionJson;

export type NewPromotion = Omit<Insertable<Promotions>, JsonColumn | 'status'> &
  PromotionJson & { status?: PromotionStatus };

export type PromotionChanges = Omit<
  Updateable<Promotions>,
  JsonColumn | 'status' | 'id' | 'site_id' | 'upstream_change_set_id' | 'created_at' | 'updated_at'
> &
  PromotionJson & { status?: PromotionStatus };

const asJson = (value: unknown) => (value === null ? null : JSON.stringify(value));

/** The JSON columns among `changes` as JSON text (absent ones stay absent). */
const jsonColumns = (changes: PromotionJson) => ({
  ...(changes.overwrite !== undefined ? { overwrite: JSON.stringify(changes.overwrite) } : {}),
  ...(changes.plan !== undefined ? { plan: asJson(changes.plan) } : {}),
  ...(changes.error !== undefined ? { error: asJson(changes.error) } : {}),
  ...(changes.media_written !== undefined ? { media_written: JSON.stringify(changes.media_written) } : {}),
});

export const insert = (row: NewPromotion, trx: Executor = db) => {
  const { overwrite, plan, error, media_written: mediaWritten, ...columns } = row;
  return trx
    .insertInto('promotions')
    .values({ ...columns, ...jsonColumns({ overwrite, plan, error, media_written: mediaWritten }) })
    .returningAll()
    .executeTakeFirstOrThrow();
};

/** By ID on any workspace: for the job. */
export const findById = (id: string, executor: Executor = db) =>
  executor.selectFrom('promotions').selectAll().where('id', '=', id).executeTakeFirst();

/** By ID on one workspace: another workspace's pull reads as not found. */
export const findOnSite = (siteId: string, id: string, executor: Executor = db) =>
  executor
    .selectFrom('promotions')
    .selectAll()
    .where('id', '=', id)
    .where('site_id', '=', siteId)
    .executeTakeFirst();

/** The row locked for one job step or a cancel. */
export const lockById = (id: string, trx: Transaction<DB>) =>
  trx.selectFrom('promotions').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();

export type PromotionListFilter = {
  changeSetId?: string;
  environmentId?: string;
  limit: number;
};

/** One workspace's pulls, newest first, optionally of one arrived set or one environment. */
export const listOnSite = (siteId: string, filter: PromotionListFilter, executor: Executor = db) =>
  executor
    .selectFrom('promotions')
    .selectAll()
    .where('site_id', '=', siteId)
    .$if(filter.changeSetId !== undefined, (qb) => qb.where('change_set_id', '=', filter.changeSetId ?? ''))
    .$if(filter.environmentId !== undefined, (qb) =>
      qb.where('environment_id', '=', filter.environmentId ?? ''),
    )
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(filter.limit)
    .execute();

/** Whether a pull through this environment is still running (an environment in use cannot be deleted). */
export const hasActiveForEnvironment = async (environmentId: string, executor: Executor = db) =>
  (await executor
    .selectFrom('promotions')
    .select('id')
    .where('environment_id', '=', environmentId)
    .where('status', 'in', ACTIVE_PROMOTION_STATUSES)
    .limit(1)
    .executeTakeFirst()) !== undefined;

/** Applies changes and stamps `updated_at`; undefined when the row is gone. */
export const update = (id: string, changes: PromotionChanges, now: Date, trx: Executor = db) => {
  const { overwrite, plan, error, media_written: mediaWritten, ...columns } = changes;
  return trx
    .updateTable('promotions')
    .set({
      ...columns,
      ...jsonColumns({ overwrite, plan, error, media_written: mediaWritten }),
      updated_at: now,
    })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirst();
};
