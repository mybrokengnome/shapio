import type { Kysely, Transaction } from 'kysely';
import { db } from '../db/index.js';
import type { DB } from '../db/types.js';

type Executor = Kysely<DB> | Transaction<DB>;

/**
 * Shared entries (plan shared-content, D3): which number of a home workspace each snapshot number of a reading
 * workspace maps to (`shared_content_links`), and the fan-out's progress per home (`shared_fanout_state`).
 * Numbers are bigints; they are read back as JavaScript numbers, as `publications.ts` does.
 */

/** A reading workspace's snapshot number and the home's number it reads shared entries at. */
export type SharedContentLink = { siteId: string; seq: number; homeSiteId: string; homeSeq: number };

/**
 * Records a link, in the transaction that took the reader's number `seq`. A number links each home at most once;
 * it may link several homes (a workspace's first number after homes appeared links every one it lacked).
 */
export const insertLink = (link: SharedContentLink, trx: Executor = db) =>
  trx
    .insertInto('shared_content_links')
    .values({
      site_id: link.siteId,
      seq: String(link.seq),
      home_site_id: link.homeSiteId,
      home_seq: String(link.homeSeq),
    })
    .execute();

/**
 * The home number a reading workspace is linked to most recently (null: never). The fan-out only links forward,
 * so this is also the greatest one. Read under the reader's sequence row lock (`publications.nextSeq`).
 */
export const findLatestHomeSeq = async (
  siteId: string,
  homeSiteId: string,
  executor: Executor = db,
): Promise<number | null> => {
  const row = await executor
    .selectFrom('shared_content_links')
    .select((eb) => eb.fn.max('home_seq').as('home_seq'))
    .where('site_id', '=', siteId)
    .where('home_site_id', '=', homeSiteId)
    .executeTakeFirst();
  return row?.home_seq === null || row?.home_seq === undefined ? null : Number(row.home_seq);
};

/**
 * For each of `homeSiteIds`, the home number a reading workspace's snapshot `seq` reads at: the link of the
 * greatest number at or below `seq`. A home with no such link is absent (the reader saw none of its entries
 * at `seq`).
 */
export const findHomeSeqsAt = async (
  siteId: string,
  seq: number,
  homeSiteIds: readonly string[],
  executor: Executor = db,
): Promise<Map<string, number>> => {
  if (homeSiteIds.length === 0) {
    return new Map();
  }
  const rows = await executor
    .selectFrom('shared_content_links as link')
    .innerJoin(
      (eb) =>
        eb
          .selectFrom('shared_content_links')
          .select((inner) => ['home_site_id', inner.fn.max('seq').as('seq')])
          .where('site_id', '=', siteId)
          .where('seq', '<=', String(seq))
          .where('home_site_id', 'in', [...new Set(homeSiteIds)])
          .groupBy('home_site_id')
          .as('latest'),
      (join) =>
        join.onRef('latest.home_site_id', '=', 'link.home_site_id').onRef('latest.seq', '=', 'link.seq'),
    )
    .select(['link.home_site_id', 'link.home_seq'])
    .where('link.site_id', '=', siteId)
    .execute();
  return new Map(rows.map((row) => [row.home_site_id, Number(row.home_seq)]));
};

/**
 * What a pinned read of a reading workspace at `seq` needs (plan shared-content, D3), in one statement: the
 * schema version live with that number (its ledger row; null for a number without one) and, per home, the
 * home number it reads at (the link of the greatest number at or below `seq`). `undefined`: no ledger row.
 */
export const findPinnedSources = async (
  siteId: string,
  seq: number,
  executor: Executor = db,
): Promise<{ schemaVersion: number | null; homeSeqs: Map<string, number> } | undefined> => {
  const rows = await executor
    .selectFrom('publication_snapshots as snapshot')
    .leftJoin(
      (eb) =>
        eb
          .selectFrom('shared_content_links as link')
          .innerJoin(
            (inner) =>
              inner
                .selectFrom('shared_content_links')
                .select((latest) => ['home_site_id', latest.fn.max('seq').as('seq')])
                .where('site_id', '=', siteId)
                .where('seq', '<=', String(seq))
                .groupBy('home_site_id')
                .as('latest'),
            (join) =>
              join
                .onRef('latest.home_site_id', '=', 'link.home_site_id')
                .onRef('latest.seq', '=', 'link.seq'),
          )
          .select(['link.site_id', 'link.home_site_id', 'link.home_seq'])
          .where('link.site_id', '=', siteId)
          .as('linked'),
      (join) => join.onRef('linked.site_id', '=', 'snapshot.site_id'),
    )
    .select(['snapshot.schema_version', 'linked.home_site_id', 'linked.home_seq'])
    .where('snapshot.site_id', '=', siteId)
    .where('snapshot.seq', '=', String(seq))
    .execute();
  const [first] = rows;
  if (!first) {
    return undefined;
  }
  const homeSeqs = new Map<string, number>();
  for (const row of rows) {
    if (row.home_site_id !== null && row.home_seq !== null) {
      homeSeqs.set(row.home_site_id, Number(row.home_seq));
    }
  }
  return { schemaVersion: first.schema_version, homeSeqs };
};

/** The links of these snapshot numbers of one reading workspace (the ledger names the home of `shared` rows). */
export const findLinksOfSnapshots = async (
  siteId: string,
  seqs: readonly number[],
  executor: Executor = db,
): Promise<SharedContentLink[]> => {
  if (seqs.length === 0) {
    return [];
  }
  const rows = await executor
    .selectFrom('shared_content_links')
    .select(['site_id', 'seq', 'home_site_id', 'home_seq'])
    .where('site_id', '=', siteId)
    .where('seq', 'in', [...new Set(seqs)].map(String))
    .execute();
  return rows.map((row) => ({
    siteId: row.site_id,
    seq: Number(row.seq),
    homeSiteId: row.home_site_id,
    homeSeq: Number(row.home_seq),
  }));
};

/** The fan-out's progress for one home. */
export type FanOutState = {
  homeSiteId: string;
  /** The home's latest number taken since it became a home. */
  requestedSeq: number;
  /** The home number every reading workspace has been linked to (or found nothing to link for). */
  linkedSeq: number;
  /** Link every reader at the next run even if no shared entry changed (a home was set, moved, or cleared). */
  force: boolean;
};

/**
 * Starts tracking a workspace as a home (when a type first gets it as home), from the home's current number;
 * a workspace that is a home already keeps its progress. The conflict path writes the row, so it waits for a
 * fan-out run that holds it (`lockFanOutState`) and that run never drops the state of a workspace becoming a
 * home again under it. Both paths record the activation's schema version (`homed_version`; the activation
 * bumped it earlier in this transaction): a reader last linked before it links the home again with its next
 * number (`publications.nextSeq`).
 */
export const ensureFanOutState = (homeSiteId: string, trx: Executor = db) =>
  trx
    .insertInto('shared_fanout_state')
    .values((eb) => {
      const current = eb
        .selectFrom('publication_state')
        .select('last_seq')
        .where('publication_state.site_id', '=', homeSiteId);
      return {
        home_site_id: homeSiteId,
        requested_seq: current,
        linked_seq: current,
        homed_version: eb.selectFrom('system_versions').select('schema_version'),
      };
    })
    .onConflict((oc) =>
      oc.column('home_site_id').doUpdateSet((eb) => ({
        updated_at: new Date(),
        homed_version: eb.selectFrom('system_versions').select('schema_version'),
      })),
    )
    .execute();

/** A home, and the schema version of the activation that last made it a type's home (null: not recorded). */
export type FanOutHome = { homeSiteId: string; homedVersion: number | null };

/**
 * Every workspace that is a home (has fan-out state). A plain read, no lock: `publications.nextSeq` asks it on
 * every number, so a workspace that is no home never touches a row of this table (no gap lock on MySQL).
 */
export const listFanOutHomes = async (executor: Executor = db): Promise<FanOutHome[]> =>
  (await executor.selectFrom('shared_fanout_state').select(['home_site_id', 'homed_version']).execute()).map(
    (row) => ({
      homeSiteId: row.home_site_id,
      homedVersion: row.homed_version === null ? null : Number(row.homed_version),
    }),
  );

/**
 * Per home a reading workspace has links to, the schema version its latest link was taken at (the ledger's
 * version of that number; schema versions only grow, so the largest is the latest link's). Homes it has no
 * link to are absent. Plain reads.
 */
export const findLatestLinkVersions = async (
  siteId: string,
  homeSiteIds: readonly string[],
  executor: Executor = db,
): Promise<Map<string, number | null>> => {
  if (homeSiteIds.length === 0) {
    return new Map();
  }
  const rows = await executor
    .selectFrom('shared_content_links as link')
    .leftJoin('publication_snapshots as ledger', (join) =>
      join.onRef('ledger.site_id', '=', 'link.site_id').onRef('ledger.seq', '=', 'link.seq'),
    )
    .select((eb) => ['link.home_site_id', eb.fn.max('ledger.schema_version').as('version')])
    .where('link.site_id', '=', siteId)
    .where('link.home_site_id', 'in', [...new Set(homeSiteIds)])
    .groupBy('link.home_site_id')
    .execute();
  return new Map(
    rows.map((row) => [row.home_site_id, row.version === null ? null : Number(row.version)] as const),
  );
};

/** Stops tracking a workspace that is no longer any type's home. */
export const deleteFanOutState = (homeSiteId: string, trx: Executor = db) =>
  trx.deleteFrom('shared_fanout_state').where('home_site_id', '=', homeSiteId).execute();

/**
 * Notes that a workspace took number `seq` (`publications.nextSeq`, in that transaction). True when the
 * workspace is a home, so the caller queues a fan-out; elsewhere it changes nothing.
 */
export const requestFanOut = async (
  trx: Transaction<DB>,
  homeSiteId: string,
  seq: number,
  now: Date = new Date(),
): Promise<boolean> => {
  const result = await trx
    .updateTable('shared_fanout_state')
    .set({ requested_seq: String(seq), updated_at: now })
    .where('home_site_id', '=', homeSiteId)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) > 0;
};

const toFanOutState = (row: {
  home_site_id: string;
  requested_seq: string | number | bigint;
  linked_seq: string | number | bigint;
  force: boolean;
}): FanOutState => ({
  homeSiteId: row.home_site_id,
  requestedSeq: Number(row.requested_seq),
  linkedSeq: Number(row.linked_seq),
  force: row.force,
});

/** One home's progress, without a lock. */
export const findFanOutState = async (
  homeSiteId: string,
  executor: Executor = db,
): Promise<FanOutState | undefined> => {
  const row = await executor
    .selectFrom('shared_fanout_state')
    .select(['home_site_id', 'requested_seq', 'linked_seq', 'force'])
    .where('home_site_id', '=', homeSiteId)
    .executeTakeFirst();
  return row ? toFanOutState(row) : undefined;
};

/** One home's progress, locked for the rest of the transaction (one fan-out run per home at a time). */
export const lockFanOutState = async (
  homeSiteId: string,
  trx: Transaction<DB>,
): Promise<FanOutState | undefined> => {
  const row = await trx
    .selectFrom('shared_fanout_state')
    .select(['home_site_id', 'requested_seq', 'linked_seq', 'force'])
    .where('home_site_id', '=', homeSiteId)
    .forUpdate()
    .executeTakeFirst();
  return row ? toFanOutState(row) : undefined;
};

/**
 * Records that every reader is linked to home number `linkedSeq` and clears `force`. The caller holds the row
 * (`lockFanOutState`) and never passes a number below the stored one.
 */
export const markLinked = (homeSiteId: string, linkedSeq: number, now: Date, trx: Executor = db) =>
  trx
    .updateTable('shared_fanout_state')
    .set({ linked_seq: String(linkedSeq), force: false, updated_at: now })
    .where('home_site_id', '=', homeSiteId)
    .execute();
