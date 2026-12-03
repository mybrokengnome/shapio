import { sql, type Kysely } from 'kysely';
import { executeIdempotentDdl } from '../../ddl.js';
import type { DB } from '../../types.js';
import {
  ITEM_SHAPE_BEFORE,
  ITEM_SHAPE_PULLED,
  STAGED_PURGE_JOB,
  stagedPurges,
} from '../20261205120000_promotion_staging.js';

/**
 * MySQL twin of `20261205120000_promotion_staging`. The shape check is swapped in one statement (drop and
 * add), which can run again as it is; the column is added idempotently, so running `up` again finishes the work.
 */
const ddlDb = (db: Kysely<unknown>) => db as unknown as Kysely<DB>;

const swapShapeCheck = (db: Kysely<unknown>, check: string) =>
  sql`
    alter table \`change_set_items\`
      drop check \`change_set_items_shape_check\`,
      add constraint \`change_set_items_shape_check\` check (${sql.raw(check)})
  `.execute(db);

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await swapShapeCheck(db, ITEM_SHAPE_PULLED);
  await executeIdempotentDdl(ddlDb(db), sql`alter table \`change_sets\` add column \`promotion_media\` json`);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  // The files sets still keep staged are purged by the media worker, as a discard does.
  for (const purge of await stagedPurges(db)) {
    await sql`
      insert ignore into \`jobs\` (\`type\`, \`payload\`, \`max_attempts\`, \`idempotency_key\`)
      values (${STAGED_PURGE_JOB.type}, cast(${purge.payload} as json), ${STAGED_PURGE_JOB.maxAttempts}, ${purge.idempotencyKey})
    `.execute(db);
  }
  await sql`alter table \`change_sets\` drop column \`promotion_media\``.execute(db);
  await sql`delete from \`change_set_items\` where \`kind\` = 'entry' and \`entry_id\` is null`.execute(db);
  await swapShapeCheck(db, ITEM_SHAPE_BEFORE);
};
