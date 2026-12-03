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
 * queues the purge of every file a set still keeps staged (the `media.purge` job a discard queues), deletes the
 * items that wait for their entry and restores the check. SQLite and MySQL have their own twins.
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

/** The `media.purge` job a discard queues (constants/media.ts), as it was when this migration was written. */
export const STAGED_PURGE_JOB = { type: 'media.purge', maxAttempts: 5 } as const;

/**
 * Every set that keeps staged files, with the purge payload of its files (`{ objects: [{ driver, key }] }`).
 * Read with the portable API; the stored JSON arrives as an object or as text depending on the dialect.
 */
export const stagedPurges = async (
  db: Kysely<unknown>,
): Promise<Array<{ idempotencyKey: string; payload: string }>> => {
  const rows = await (db as Kysely<{ change_sets: { id: string; promotion_media: unknown } }>)
    .selectFrom('change_sets')
    .select(['id', 'promotion_media'])
    .where('promotion_media', 'is not', null)
    .execute();
  return rows.flatMap((row) => {
    const media = (
      typeof row.promotion_media === 'string' ? JSON.parse(row.promotion_media) : row.promotion_media
    ) as { assets?: Array<{ storageDriver?: unknown; storageKey?: unknown }> } | null;
    const objects = (media?.assets ?? []).flatMap((asset) =>
      typeof asset.storageDriver === 'string' && typeof asset.storageKey === 'string'
        ? [{ driver: asset.storageDriver, key: asset.storageKey }]
        : [],
    );
    return objects.length === 0
      ? []
      : [
          {
            idempotencyKey: `${STAGED_PURGE_JOB.type}:promotion:${row.id}:down`,
            payload: JSON.stringify({ objects }),
          },
        ];
  });
};

export const up = async (db: Kysely<unknown>): Promise<void> => {
  await swapShapeCheck(db, ITEM_SHAPE_PULLED);
  await sql`alter table change_sets add column promotion_media jsonb`.execute(db);
};

export const down = async (db: Kysely<unknown>): Promise<void> => {
  for (const purge of await stagedPurges(db)) {
    await sql`
      insert into jobs (type, payload, max_attempts, idempotency_key)
      values (${STAGED_PURGE_JOB.type}, ${purge.payload}::jsonb, ${STAGED_PURGE_JOB.maxAttempts}, ${purge.idempotencyKey})
      on conflict do nothing
    `.execute(db);
  }
  await sql`alter table change_sets drop column promotion_media`.execute(db);
  // Items that wait for the ship to create their entry cannot exist under the earlier shape check.
  await sql`delete from change_set_items where kind = 'entry' and entry_id is null`.execute(db);
  await swapShapeCheck(db, ITEM_SHAPE_BEFORE);
};
