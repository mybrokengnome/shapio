import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '../src/db/index.js';
import * as postgresMigration from '../src/db/migrations/20261203120000_environments_and_promotions.js';
import * as postgresStaging from '../src/db/migrations/20261205120000_promotion_staging.js';
import * as mysqlMigration from '../src/db/migrations/mysql/20261203120000_environments_and_promotions.js';
import * as mysqlStaging from '../src/db/migrations/mysql/20261205120000_promotion_staging.js';
import * as sqliteMigration from '../src/db/migrations/sqlite/20261203120000_environments_and_promotions.js';
import * as sqliteStaging from '../src/db/migrations/sqlite/20261205120000_promotion_staging.js';
import * as adminRolesRepository from '../src/repositories/adminRoles.js';
import * as changeSetItemsRepository from '../src/repositories/changeSetItems.js';
import * as changeSetsRepository from '../src/repositories/changeSets.js';
import * as environmentsRepository from '../src/repositories/environments.js';
import { getPermissionsVersion } from '../src/repositories/permissionsVersion.js';
import * as promotionsRepository from '../src/repositories/promotions.js';
import { testDialect } from './helpers/dialect.js';
import { useTestDatabase } from './helpers/testDatabase.js';

const MIGRATIONS = { postgres: postgresMigration, mysql: mysqlMigration, sqlite: sqliteMigration } as const;
/** The later migration that lets pulled items wait for their entry: undone first, redone last. */
const STAGING = { postgres: postgresStaging, mysql: mysqlStaging, sqlite: sqliteStaging } as const;

const HASH = `sha256:${'a'.repeat(64)}`;

/**
 * Environments and pulls (plan promotion), on every dialect: the new tables, columns and keys work, `down`
 * discards arrived sets that have not shipped (and the bare entries they created), keeps shipped ones, removes
 * pull jobs, `changes.export` grants and the `change_set.pulled` event, and `down` then `up` round-trips.
 */
describe('migration: environments and promotions', () => {
  const database = useTestDatabase();
  const migration = MIGRATIONS[testDialect()];
  const staging = STAGING[testDialect()];
  const down = async (db: Kysely<unknown>) => {
    await staging.down(db);
    await migration.down(db);
  };
  const up = async (db: Kysely<unknown>) => {
    await migration.up(db);
    await staging.up(db);
  };
  const migrationDb = () => database.current.db as unknown as Kysely<unknown>;

  const primarySite = async (db: Database) =>
    (await db.selectFrom('sites').select('id').where('is_primary', '=', true).executeTakeFirstOrThrow()).id;

  const environmentRow = (siteId: string, name: string) => ({
    site_id: siteId,
    name,
    url: 'https://dev.example.com',
    upstream_site_key: 'main',
    secrets_encrypted: 'sealed',
  });

  const createModel = async (db: Database, siteId: string) => {
    const id = randomUUID();
    await db
      .insertInto('models')
      .values({ id, api_key: `m${id.slice(0, 8)}`, kind: 'collection', site_id: siteId })
      .execute();
    return id;
  };

  const promotionItem = (pulledBy: string) => ({
    data: { title: 'Hello' },
    expectedHash: HASH,
    source: { revisionId: null, createdAt: null },
    pulledBy: { type: 'admin' as const, id: pulledBy },
  });

  const arrivedSet = async (db: Database, siteId: string, status: changeSetsRepository.ChangeSetStatus) =>
    changeSetsRepository.insert(
      {
        site_id: siteId,
        title: `Arrived ${status}`,
        status,
        promoted_from: JSON.stringify({ origin: { changeSetId: randomUUID() } }),
        promotion_key: `sha256:${randomUUID()}`,
      },
      db,
    );

  it('stores environments, pulls, provenance, keys and items, with their defaults and unique keys', async () => {
    const { db } = database.current;
    const siteId = await primarySite(db);
    const environment = await environmentsRepository.insert(environmentRow(siteId, 'Staging'), db);
    expect(environment).toMatchObject({
      position: 0,
      allow_private_network: false,
      enabled: true,
      version: 1,
      created_by: null,
      secret_env_refs: {},
    });
    // Names are unique per workspace, whatever their case.
    await expect(environmentsRepository.insert(environmentRow(siteId, 'STAGING'), db)).rejects.toThrow();

    const updated = await environmentsRepository.update(
      siteId,
      environment.id,
      { name: 'Dev', enabled: false },
      1,
      new Date(),
      db,
    );
    expect(updated).toMatchObject({ name: 'Dev', enabled: false, version: 2 });
    expect(
      await environmentsRepository.update(siteId, environment.id, { name: 'Stale' }, 1, new Date(), db),
    ).toBeUndefined();

    const set = await changeSetsRepository.insert(
      { site_id: siteId, title: 'Pulled', promotion_key: HASH, promoted_from: JSON.stringify({ x: 1 }) },
      db,
    );
    expect((await changeSetsRepository.findByPromotionKey(siteId, HASH, db))?.id).toBe(set.id);
    await expect(
      changeSetsRepository.insert({ site_id: siteId, title: 'Twice', promotion_key: HASH }, db),
    ).rejects.toThrow();
    // Sets without a key never conflict.
    await changeSetsRepository.insert({ site_id: siteId, title: 'Plain one' }, db);
    await changeSetsRepository.insert({ site_id: siteId, title: 'Plain two' }, db);
    await changeSetsRepository.clearPromotionKey(set.id, db);
    expect(await changeSetsRepository.findByPromotionKey(siteId, HASH, db)).toBeUndefined();

    const promotion = await promotionsRepository.insert(
      {
        site_id: siteId,
        environment_id: environment.id,
        environment_name: 'Dev',
        upstream_change_set_id: randomUUID(),
        upstream_title: 'Launch',
        overwrite: [{ entryId: randomUUID(), locale: 'en', targetPin: `pin:${'0'.repeat(64)}` }],
      },
      db,
    );
    expect(promotion).toMatchObject({ status: 'queued', plan: null, error: null, media_written: [] });
    expect(promotion.overwrite).toHaveLength(1);
    expect(await promotionsRepository.hasActiveForEnvironment(environment.id, db)).toBe(true);
    const done = await promotionsRepository.update(
      promotion.id,
      { status: 'done', change_set_id: set.id, media_written: ['public/a.png'], finished_at: new Date() },
      new Date(),
      db,
    );
    expect(done).toMatchObject({ status: 'done', change_set_id: set.id, media_written: ['public/a.png'] });
    expect(await promotionsRepository.hasActiveForEnvironment(environment.id, db)).toBe(false);
    await expect(
      db.updateTable('promotions').set({ status: 'bogus' }).where('id', '=', promotion.id).execute(),
    ).rejects.toThrow();
    expect(
      (await promotionsRepository.listOnSite(siteId, { changeSetId: set.id, limit: 10 }, db)).map(
        (row) => row.id,
      ),
    ).toEqual([promotion.id]);

    const modelId = await createModel(db, siteId);
    const entry = await db
      .insertInto('entries')
      .values({ site_id: siteId, model_id: modelId })
      .returning('id')
      .executeTakeFirstOrThrow();
    const pulledBy = randomUUID();
    await changeSetItemsRepository.insertPromotionItems(
      set.id,
      [{ entryId: entry.id, modelId, locale: 'en', action: 'publish', promotion: promotionItem(pulledBy) }],
      db,
    );
    const [item] = await changeSetItemsRepository.listForSet(set.id, db);
    expect(item).toMatchObject({ kind: 'entry', source_revision_id: null, site_id: siteId });
    expect(item?.promotion).toEqual(promotionItem(pulledBy));

    // Deleting the environment keeps the pull, without its link.
    await environmentsRepository.deleteOnSite(siteId, environment.id, db);
    expect((await promotionsRepository.findById(promotion.id, db))?.environment_id).toBeNull();
  });

  it('deletes environments and pulls with their workspace', async () => {
    const { db } = database.current;
    const site = await db
      .insertInto('sites')
      .values({ key: 'other', name: 'Other' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const environment = await environmentsRepository.insert(environmentRow(site.id, 'Staging'), db);
    // Another workspace may use the same name.
    await environmentsRepository.insert(environmentRow(await primarySite(db), 'Staging'), db);
    await promotionsRepository.insert(
      {
        site_id: site.id,
        environment_id: environment.id,
        environment_name: 'Staging',
        upstream_change_set_id: randomUUID(),
        upstream_title: 'Launch',
      },
      db,
    );
    await db.deleteFrom('sites').where('id', '=', site.id).execute();
    expect(await environmentsRepository.list(site.id, db)).toEqual([]);
    expect(await promotionsRepository.listOnSite(site.id, { limit: 10 }, db)).toEqual([]);
  });

  it('down discards unshipped arrived sets, removes the feature, and up restores the schema', async () => {
    const { db } = database.current;
    const siteId = await primarySite(db);
    const modelId = await createModel(db, siteId);
    const pulledBy = randomUUID();
    const sets: Record<string, string> = {};
    for (const status of ['open', 'scheduled', 'failed'] as const) {
      const set = await arrivedSet(db, siteId, status);
      sets[status] = set.id;
      // An entry the ship would create: no row yet, the item names it.
      await changeSetItemsRepository.insertPromotionItems(
        set.id,
        [
          {
            entryId: null,
            modelId,
            locale: 'en',
            action: 'publish',
            promotion: { ...promotionItem(pulledBy), newEntryId: randomUUID() },
          },
        ],
        db,
      );
    }
    const shippedSet = await arrivedSet(db, siteId, 'shipped');
    sets.shipped = shippedSet.id;
    const shippedEntry = await db
      .insertInto('entries')
      .values({ site_id: siteId, model_id: modelId })
      .returning('id')
      .executeTakeFirstOrThrow();
    await changeSetItemsRepository.insertPromotionItems(
      shippedSet.id,
      [
        {
          entryId: shippedEntry.id,
          modelId,
          locale: 'en',
          action: 'publish',
          promotion: promotionItem(pulledBy),
        },
      ],
      db,
    );
    const ordinary = await changeSetsRepository.insert({ site_id: siteId, title: 'Ordinary' }, db);
    await db
      .insertInto('jobs')
      .values({ type: 'changeSet.pull', payload: JSON.stringify({ promotionId: randomUUID() }) })
      .execute();
    const exporter = await adminRolesRepository.insert(
      { key: 'exporter', name: 'Exporter', description: '', kind: 'admin', is_system: false },
      db,
    );
    await adminRolesRepository.insertPermissionsIfAbsent(
      [{ role_id: exporter.id, action: 'changes.export', model_id: null, condition: null, field_ids: null }],
      db,
    );
    await db
      .insertInto('webhooks')
      .values({
        name: 'Pulls',
        url: 'https://example.com/hook',
        events: ['change_set.pulled', 'change_set.shipped'],
        secret_encrypted: 'x',
      })
      .execute();
    const before = await getPermissionsVersion(db);

    await down(migrationDb());

    const statusOf = async (id: string) =>
      (await db.selectFrom('change_sets').select('status').where('id', '=', id).executeTakeFirstOrThrow())
        .status;
    expect(await statusOf(sets.open ?? '')).toBe('discarded');
    expect(await statusOf(sets.scheduled ?? '')).toBe('discarded');
    expect(await statusOf(sets.failed ?? '')).toBe('discarded');
    expect(await statusOf(sets.shipped ?? '')).toBe('shipped');
    expect(await statusOf(ordinary.id)).toBe('open');
    // Items still waiting for the ship to create their entry go with the later migration's `down` (the earlier
    // shape check needs an entry); the shipped set's item stays.
    const leftItems = await db
      .selectFrom('change_set_items')
      .select(['change_set_id', 'entry_id'])
      .where('change_set_id', 'in', Object.values(sets))
      .execute();
    expect(leftItems).toEqual([{ change_set_id: sets.shipped, entry_id: shippedEntry.id }]);
    expect(await db.selectFrom('jobs').select('id').where('type', '=', 'changeSet.pull').execute()).toEqual(
      [],
    );
    expect(
      await db
        .selectFrom('admin_role_permissions')
        .select('id')
        .where('action', '=', 'changes.export')
        .execute(),
    ).toEqual([]);
    expect(await getPermissionsVersion(db)).toBe(before + 1);
    const hooks = await db.selectFrom('webhooks').select('events').where('name', '=', 'Pulls').execute();
    expect(hooks.map((hook) => hook.events)).toEqual([['change_set.shipped']]);

    await up(migrationDb());
    const rows = await db
      .selectFrom('change_sets')
      .select(['promoted_from', 'promotion_key'])
      .where('id', '=', sets.shipped ?? '')
      .execute();
    expect(rows).toEqual([{ promoted_from: null, promotion_key: null }]);
    expect(await environmentsRepository.list(siteId, db)).toEqual([]);
    const items = await db
      .selectFrom('change_set_items')
      .select('promotion')
      .where('change_set_id', '=', sets.shipped ?? '')
      .execute();
    expect(items).toEqual([{ promotion: null }]);

    // A second round trip with nothing to clean up.
    await down(migrationDb());
    await up(migrationDb());
  });
});
