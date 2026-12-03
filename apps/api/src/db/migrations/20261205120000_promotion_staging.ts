import { sql, type Kysely } from 'kysely';

/**
 * Pulled change sets hold what they create until they ship (plan promotion §5, §7):
 * - `change_set_items`: a pulled item whose entry does not exist here yet has no `entry_id` until the set ships
 *   (the ship creates the entry; `promotion.newEntryId` names it), so the shape check lets an entry item
 *   without `entry_id` through when it has `promotion`.
 * - `change_sets.promotion_media`: the media folders and assets a pulled set brings, with the type and storage
 *   key this instance decided. No asset row exists until the set ships, so nothing serves, lists or links the
 *   files before a person has reviewed and shipped the set; discarding the set deletes them.
 * The shape check is replaced (PostgreSQL adds it `not valid` and validates it); one column is added. `down`
 * deletes the items that wait for their entry and restores the check (the staged files of open sets are left
 * to the operator: their sets' items cannot ship any more). SQLite and MySQL have their own twins.
 */
/** The shape check `up` installs: an entry item names its entry, or is a pulled one that creates it at ship. */
export const ITEM_SHAPE_PULLED = `(kind = 'entry' and (entry_id is not null or promotion is not null)
  and model_id is not null and locale is not null and action is not null and schema_draft_id is null)
  or (kind = 'schema' and schema_draft_id is not null and entry_id is null and source_revision_id is null)`;
/** The shape check before this migration (restored by `down`). */
export const ITEM_SHAPE_BEFORE = `(kind = 'entry' and entry_id is not null and model_id is not null and locale is not null
  and action is not null and schema_draft_id is null)
  or (kind = 'schema' and schema_draft_id is not null and entry_id is null and source_revision_id is null)`;

const swapShapeCheck = async (db: Kysely<unknown>, check: string) => {
  await sql`
    alter table change_set_items
      drop constraint change_set_items_shape_check,
      add constraint change_set_items_shape_check check (${sql.raw(check)}) not valid
  `.execute(db);
  await sql`alter table change_set_items validate constraint change_set_items_shape_check`.execute(db);
};

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await swapShapeCheck(db, ITEM_SHAPE_PULLED);
  await sql`alter table change_sets add column promotion_media jsonb`.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  await sql`alter table change_sets drop column promotion_media`.execute(db);
  // Items that wait for the ship to create their entry cannot exist under the earlier shape check.
  await sql`delete from change_set_items where kind = 'entry' and entry_id is null`.execute(db);
  await swapShapeCheck(db, ITEM_SHAPE_BEFORE);
};
