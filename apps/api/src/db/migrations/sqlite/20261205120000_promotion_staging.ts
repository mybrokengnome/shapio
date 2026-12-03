import { sql, type Kysely } from 'kysely';
import {
  ITEM_SHAPE_BEFORE,
  ITEM_SHAPE_PULLED,
  STAGED_PURGE_JOB,
  stagedPurges,
} from '../20261205120000_promotion_staging.js';
import { rebuildWithCheck } from './rebuildWithCheck.js';

/**
 * SQLite twin of `../20261205120000_promotion_staging.ts`. A check constraint cannot change in place, so
 * `change_set_items` is rebuilt both ways (`./rebuildWithCheck.ts`) with the matching shape check; the
 * `promotion_media` column is added and dropped as usual.
 */
const SHAPE_CHECK =
  /constraint "change_set_items_shape_check" CHECK \(.*?\),(\s*)constraint "change_set_items_status_check"/is;

/** `change_set_items` rebuilt with the shape check that lets pulled items wait for their entry, or the earlier one. */
const rebuildItems = (db: Kysely<unknown>, step: string, pulled: boolean) =>
  rebuildWithCheck(db, {
    table: 'change_set_items',
    step,
    rewrite: (definition) => {
      if (!/^create table "change_set_items"/i.test(definition) || !SHAPE_CHECK.test(definition)) {
        throw new Error(`change_set_items: unexpected definition ${definition}`);
      }
      const shape = (pulled ? ITEM_SHAPE_PULLED : ITEM_SHAPE_BEFORE).replace(/\s+/g, ' ');
      return definition.replace(
        SHAPE_CHECK,
        `constraint "change_set_items_shape_check" CHECK (${shape}),$1constraint "change_set_items_status_check"`,
      );
    },
  });

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await rebuildItems(db, 'promotion_staging', true);
  await sql`alter table "change_sets" add column "promotion_media" text_jsonb`.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  // The files sets still keep staged are purged by the media worker, as a discard does.
  for (const purge of await stagedPurges(db)) {
    await sql`
      insert into "jobs" (type, payload, max_attempts, idempotency_key)
      values (${STAGED_PURGE_JOB.type}, ${purge.payload}, ${STAGED_PURGE_JOB.maxAttempts}, ${purge.idempotencyKey})
      on conflict do nothing
    `.execute(db);
  }
  await sql`alter table "change_sets" drop column "promotion_media"`.execute(db);
  await sql`delete from "change_set_items" where kind = 'entry' and entry_id is null`.execute(db);
  await rebuildItems(db, 'promotion_staging_down', false);
};
