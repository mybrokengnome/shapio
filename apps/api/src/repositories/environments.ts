import type { Insertable, Kysely, Selectable, Transaction, Updateable } from 'kysely';
import { db } from '../db/index.js';
import type { DB, Environments } from '../db/types.js';

type Executor = Kysely<DB> | Transaction<DB>;

/**
 * Environments (plan promotion): the upstream instances one workspace can pull change sets from. The read token
 * is in `secrets_encrypted` / `secret_env_refs`, as deployment connections keep theirs; callers never return it.
 */
export type EnvironmentRow = Selectable<Environments>;
export type NewEnvironment = Insertable<Environments>;
export type EnvironmentChanges = Omit<Updateable<Environments>, 'id' | 'site_id' | 'version' | 'updated_at'>;

/** One workspace's environments, in their order. */
export const list = (siteId: string, executor: Executor = db) =>
  executor
    .selectFrom('environments')
    .selectAll()
    .where('site_id', '=', siteId)
    .orderBy('position')
    .orderBy('created_at')
    .orderBy('id')
    .execute();

/** By ID on any workspace: for the pull job, which starts from a `promotions` row. */
export const findById = (id: string, executor: Executor = db) =>
  executor.selectFrom('environments').selectAll().where('id', '=', id).executeTakeFirst();

/** By ID on one workspace: another workspace's environment reads as not found. */
export const findOnSite = (siteId: string, id: string, executor: Executor = db) =>
  executor
    .selectFrom('environments')
    .selectAll()
    .where('id', '=', id)
    .where('site_id', '=', siteId)
    .executeTakeFirst();

export const lockOnSite = (siteId: string, id: string, trx: Transaction<DB>) =>
  trx
    .selectFrom('environments')
    .selectAll()
    .where('id', '=', id)
    .where('site_id', '=', siteId)
    .forUpdate()
    .executeTakeFirst();

export const insert = (row: NewEnvironment, trx: Executor = db) =>
  trx.insertInto('environments').values(row).returningAll().executeTakeFirstOrThrow();

/** Applies changes and bumps the version; undefined when the row is gone or not at `expectedVersion`. */
export const update = (
  siteId: string,
  id: string,
  changes: EnvironmentChanges,
  expectedVersion: number | undefined,
  now: Date,
  trx: Executor = db,
) =>
  trx
    .updateTable('environments')
    .set((eb) => ({ ...changes, version: eb('version', '+', eb.lit(1)), updated_at: now }))
    .where('id', '=', id)
    .where('site_id', '=', siteId)
    .$if(expectedVersion !== undefined, (qb) => qb.where('version', '=', expectedVersion ?? 0))
    .returningAll()
    .executeTakeFirst();

export const deleteOnSite = (siteId: string, id: string, trx: Executor = db) =>
  trx.deleteFrom('environments').where('id', '=', id).where('site_id', '=', siteId).executeTakeFirst();
