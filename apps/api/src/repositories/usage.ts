import type { ExpressionBuilder, Kysely, Transaction } from 'kysely';
import { db } from '../db/index.js';
import { concat, pathSegment } from '../db/sql/text.js';
import { dateParam, greatestOf } from '../db/sql/time.js';
import { asBigint, asTimestamp } from '../db/sql/typed.js';
import { anyOf, latestNonNull } from '../db/sql/values.js';
import type { DB } from '../db/types.js';

type Executor = Kysely<DB> | Transaction<DB>;

/**
 * Daily usage counters (`field_reads`, `token_reads`, `schema_version_reads`), written by the usage
 * aggregator's flush and read by the usage API and change-set reviews. A flush is one multi-row upsert per
 * table, so concurrent instances add up instead of overwriting each other.
 */
export type UsageSelection = 'explicit' | 'implicit';

export type FieldReadRow = {
  day: string;
  siteId: string;
  modelId: string;
  fieldPath: string;
  principalKey: string;
  selection: UsageSelection;
  reads: number;
  lastReadAt: Date;
};

export type TokenReadRow = {
  day: string;
  siteId: string;
  principalKey: string;
  requests: number;
  lastSnapshot: number | null;
  /**
   * The schema version the principal's latest request in the batch named; null when it
   * named none.
   */
  lastSchemaVersion: number | null;
  lastReadAt: Date;
};

/** Requests one principal made on one day at one schema version (named, or its token's pin). */
export type SchemaVersionReadRow = {
  day: string;
  siteId: string;
  principalKey: string;
  schemaVersion: number;
  reads: number;
  lastReadAt: Date;
};

export const upsertFieldReads = async (rows: readonly FieldReadRow[], trx: Executor = db) => {
  if (rows.length === 0) {
    return;
  }
  await trx
    .insertInto('field_reads')
    .values(
      rows.map((row) => ({
        day: row.day,
        site_id: row.siteId,
        model_id: row.modelId,
        field_path: row.fieldPath,
        principal_key: row.principalKey,
        selection: row.selection,
        reads: String(row.reads),
        last_read_at: row.lastReadAt,
      })),
    )
    .onConflict((conflict) =>
      conflict
        .columns(['day', 'site_id', 'model_id', 'field_path', 'principal_key', 'selection'])
        .doUpdateSet((eb) => ({
          reads: eb('field_reads.reads', '+', eb.ref('excluded.reads')),
          last_read_at: greatestOf(eb.ref('field_reads.last_read_at'), eb.ref('excluded.last_read_at')),
        })),
    )
    .execute();
};

export const upsertTokenReads = async (rows: readonly TokenReadRow[], trx: Executor = db) => {
  if (rows.length === 0) {
    return;
  }
  await trx
    .insertInto('token_reads')
    .values(
      rows.map((row) => ({
        day: row.day,
        site_id: row.siteId,
        principal_key: row.principalKey,
        requests: String(row.requests),
        last_snapshot: row.lastSnapshot === null ? null : String(row.lastSnapshot),
        last_schema_version: row.lastSchemaVersion,
        last_read_at: row.lastReadAt,
      })),
    )
    .onConflict((conflict) =>
      conflict.columns(['day', 'site_id', 'principal_key']).doUpdateSet((eb) => ({
        requests: eb('token_reads.requests', '+', eb.ref('excluded.requests')),
        // The newer flush's pin wins; a flush without a pin keeps the one already recorded.
        last_snapshot: eb
          .case()
          .when('excluded.last_read_at', '>=', eb.ref('token_reads.last_read_at'))
          .then(eb.fn.coalesce('excluded.last_snapshot', 'token_reads.last_snapshot'))
          .else(eb.fn.coalesce('token_reads.last_snapshot', 'excluded.last_snapshot'))
          .end(),
        // The newer flush's schema version wins, null included: a token that stops naming one is back on
        // today's shape from its next flush on.
        last_schema_version: eb
          .case()
          .when('excluded.last_read_at', '>=', eb.ref('token_reads.last_read_at'))
          .then(eb.ref('excluded.last_schema_version'))
          .else(eb.ref('token_reads.last_schema_version'))
          .end(),
        last_read_at: greatestOf(eb.ref('token_reads.last_read_at'), eb.ref('excluded.last_read_at')),
      })),
    )
    .execute();
};

export const upsertSchemaVersionReads = async (rows: readonly SchemaVersionReadRow[], trx: Executor = db) => {
  if (rows.length === 0) {
    return;
  }
  await trx
    .insertInto('schema_version_reads')
    .values(
      rows.map((row) => ({
        day: row.day,
        site_id: row.siteId,
        principal_key: row.principalKey,
        schema_version: row.schemaVersion,
        reads: String(row.reads),
        last_read_at: row.lastReadAt,
      })),
    )
    .onConflict((conflict) =>
      conflict.columns(['day', 'site_id', 'principal_key', 'schema_version']).doUpdateSet((eb) => ({
        reads: eb('schema_version_reads.reads', '+', eb.ref('excluded.reads')),
        last_read_at: greatestOf(
          eb.ref('schema_version_reads.last_read_at'),
          eb.ref('excluded.last_read_at'),
        ),
      })),
    )
    .execute();
};

/** The token's name for `token:<id>` keys (null for other principals and deleted tokens). */
const tokenName = (eb: ExpressionBuilder<DB & { fr: { principal_key: string } }, 'fr'>) =>
  eb
    .selectFrom('api_tokens as t')
    .select('t.name')
    .where((w) => w(concat('token:', w.cast<string>('t.id', 'text')), '=', w.ref('fr.principal_key')));

export type FieldUsageRow = {
  /** The site the reads were made on, with its key. */
  siteId: string;
  siteKey: string;
  fieldPath: string;
  principalKey: string;
  tokenName: string | null;
  selection: UsageSelection;
  reads: number;
  lastReadAt: Date;
};

const toFieldUsage = (row: {
  site_id: string;
  site_key: string;
  field_path: string;
  principal_key: string;
  token_name: string | null;
  selection: string;
  reads: string | number | bigint;
  last_read_at: Date;
}): FieldUsageRow => ({
  siteId: row.site_id,
  siteKey: row.site_key,
  fieldPath: row.field_path,
  principalKey: row.principal_key,
  tokenName: row.token_name,
  selection: row.selection as UsageSelection,
  reads: Number(row.reads),
  lastReadAt: row.last_read_at,
});

/**
 * Reads of one model's fields on one site since `sinceDay` (inclusive), per field path, principal and
 * selection. `inherited`: the model's kinds, whose reads of the fields they inherit
 * from it (`fieldIds`, the first path segment) count towards it too.
 */
export const fieldUsageForModel = async (
  siteId: string,
  modelId: string,
  sinceDay: string,
  trx: Executor = db,
  inherited?: { modelIds: readonly string[]; fieldIds: readonly string[] },
) =>
  (
    await trx
      .selectFrom('field_reads as fr')
      .innerJoin('sites as s', 's.id', 'fr.site_id')
      .select([
        'fr.site_id',
        's.key as site_key',
        'fr.field_path',
        'fr.principal_key',
        'fr.selection',
        (eb) => tokenName(eb).as('token_name'),
        (eb) => eb.fn.sum<string>('fr.reads').as('reads'),
        (eb) => asTimestamp(eb.fn.max('fr.last_read_at')).as('last_read_at'),
      ])
      .where('fr.site_id', '=', siteId)
      .where((eb) =>
        inherited && inherited.modelIds.length > 0 && inherited.fieldIds.length > 0
          ? eb.or([
              eb('fr.model_id', '=', modelId),
              eb.and([
                eb('fr.model_id', 'in', inherited.modelIds),
                anyOf(pathSegment(eb.ref('fr.field_path'), 1), inherited.fieldIds, 'text'),
              ]),
            ])
          : eb('fr.model_id', '=', modelId),
      )
      .where('fr.day', '>=', dateParam(sinceDay))
      .groupBy(['fr.site_id', 's.key', 'fr.field_path', 'fr.principal_key', 'fr.selection'])
      .orderBy('fr.field_path')
      .orderBy('reads', 'desc')
      .execute()
  ).map(toFieldUsage);

/**
 * Reads since `sinceDay` of field paths that involve any of `fieldIds`: the field itself, a populated
 * relation's target field (`rel.<id>`), and a relation read through to its targets (`<id>.sub`). Spans
 * every site (the schema is shared), per site.
 */
export const fieldUsageForFields = async (
  fieldIds: readonly string[],
  sinceDay: string,
  trx: Executor = db,
) => {
  if (fieldIds.length === 0) {
    return [];
  }
  const ids = [...fieldIds];
  return (
    await trx
      .selectFrom('field_reads as fr')
      .innerJoin('sites as s', 's.id', 'fr.site_id')
      .select([
        'fr.site_id',
        's.key as site_key',
        'fr.field_path',
        'fr.principal_key',
        'fr.selection',
        (eb) => tokenName(eb).as('token_name'),
        (eb) => eb.fn.sum<string>('fr.reads').as('reads'),
        (eb) => asTimestamp(eb.fn.max('fr.last_read_at')).as('last_read_at'),
      ])
      .where('fr.day', '>=', dateParam(sinceDay))
      .where((eb) =>
        eb.or([
          anyOf(pathSegment(eb.ref('fr.field_path'), 1), ids, 'text'),
          anyOf(pathSegment(eb.ref('fr.field_path'), 2), ids, 'text'),
        ]),
      )
      .groupBy(['fr.site_id', 's.key', 'fr.field_path', 'fr.principal_key', 'fr.selection'])
      .execute()
  ).map(toFieldUsage);
};

type PrincipalSummaryRow = {
  principalKey: string;
  tokenName: string | null;
  requests: number;
  lastSnapshot: number | null;
  lastReadAt: Date;
};

/**
 * Per principal on one site since `sinceDay`: requests, the last read and the snapshot it last pinned (from
 * the most recent day that recorded one; snapshot numbers are per site).
 */
export const principalSummaries = async (
  siteId: string,
  sinceDay: string,
  trx: Executor = db,
): Promise<PrincipalSummaryRow[]> => {
  const rows = await trx
    .selectFrom('token_reads as fr')
    .select([
      'fr.principal_key',
      (eb) => tokenName(eb).as('token_name'),
      (eb) => eb.fn.sum<string>('fr.requests').as('requests'),
      (eb) => asTimestamp(eb.fn.max('fr.last_read_at')).as('last_read_at'),
      asBigint<string | null>(latestNonNull('fr.last_snapshot', 'fr.day')).as('last_snapshot'),
    ])
    .where('fr.site_id', '=', siteId)
    .where('fr.day', '>=', dateParam(sinceDay))
    .groupBy('fr.principal_key')
    .orderBy('requests', 'desc')
    .execute();
  return rows.map((row) => ({
    principalKey: row.principal_key,
    tokenName: row.token_name,
    requests: Number(row.requests),
    lastSnapshot: row.last_snapshot === null ? null : Number(row.last_snapshot),
    lastReadAt: row.last_read_at,
  }));
};

export type SchemaVersionReaderRow = {
  siteId: string;
  siteKey: string;
  principalKey: string;
  tokenName: string | null;
  /** The schema version the principal's latest request named. */
  schemaVersion: number;
  lastReadAt: Date;
};

/**
 * Per principal (and site), the schema version its most recent day bucket recorded, when that names one:
 * the version the principal is on now. Days the retention job has not pruned count.
 * `siteIds`: only those sites (every site when omitted).
 */
export const latestSchemaVersions = async (
  siteIds?: readonly string[],
  trx: Executor = db,
): Promise<SchemaVersionReaderRow[]> => {
  if (siteIds?.length === 0) {
    return [];
  }
  let query = trx
    .selectFrom('token_reads as fr')
    .innerJoin(
      (eb) =>
        eb
          .selectFrom('token_reads')
          .select((inner) => ['site_id', 'principal_key', inner.fn.max('day').as('day')])
          .groupBy(['site_id', 'principal_key'])
          .as('latest'),
      (join) =>
        join
          .onRef('latest.site_id', '=', 'fr.site_id')
          .onRef('latest.principal_key', '=', 'fr.principal_key')
          .onRef('latest.day', '=', 'fr.day'),
    )
    .innerJoin('sites as s', 's.id', 'fr.site_id')
    .select([
      'fr.site_id',
      's.key as site_key',
      'fr.principal_key',
      'fr.last_schema_version',
      'fr.last_read_at',
      (eb) => tokenName(eb).as('token_name'),
    ])
    .where('fr.last_schema_version', 'is not', null);
  if (siteIds) {
    query = query.where('fr.site_id', 'in', [...siteIds]);
  }
  const rows = await query.orderBy('fr.last_read_at', 'desc').orderBy('fr.principal_key').execute();
  return rows.map((row) => ({
    siteId: row.site_id,
    siteKey: row.site_key,
    principalKey: row.principal_key,
    tokenName: row.token_name,
    schemaVersion: Number(row.last_schema_version),
    lastReadAt: row.last_read_at,
  }));
};

export type VersionReadsRow = {
  schemaVersion: number;
  principalKey: string;
  tokenName: string | null;
  reads: number;
  lastReadAt: Date;
};

/** Per schema version and principal on one site since `sinceDay` (inclusive): requests and the last one. */
export const schemaVersionReadsSince = async (
  siteId: string,
  sinceDay: string,
  trx: Executor = db,
): Promise<VersionReadsRow[]> => {
  const rows = await trx
    .selectFrom('schema_version_reads as fr')
    .select([
      'fr.schema_version',
      'fr.principal_key',
      (eb) => tokenName(eb).as('token_name'),
      (eb) => eb.fn.sum<string>('fr.reads').as('reads'),
      (eb) => asTimestamp(eb.fn.max('fr.last_read_at')).as('last_read_at'),
    ])
    .where('fr.site_id', '=', siteId)
    .where('fr.day', '>=', dateParam(sinceDay))
    .groupBy(['fr.schema_version', 'fr.principal_key'])
    .execute();
  return rows.map((row) => ({
    schemaVersion: Number(row.schema_version),
    principalKey: row.principal_key,
    tokenName: row.token_name,
    reads: Number(row.reads),
    lastReadAt: row.last_read_at,
  }));
};

const deleted = (result: { numDeletedRows: bigint }) => Number(result.numDeletedRows);

/** Deletes up to `limit` field-read buckets older than `beforeDay`; returns how many went. */
export const pruneFieldReads = async (beforeDay: string, limit: number, trx: Executor = db) =>
  deleted(
    await trx
      .deleteFrom('field_reads')
      .where((eb) =>
        eb(
          eb.refTuple('day', 'model_id', 'field_path', 'principal_key', 'selection'),
          'in',
          eb
            .selectFrom('field_reads')
            .select(['day', 'model_id', 'field_path', 'principal_key', 'selection'])
            .where('day', '<', dateParam(beforeDay))
            .limit(limit)
            .$asTuple('day', 'model_id', 'field_path', 'principal_key', 'selection'),
        ),
      )
      .executeTakeFirstOrThrow(),
  );

/** Deletes up to `limit` per-principal buckets older than `beforeDay`; returns how many went. */
export const pruneTokenReads = async (beforeDay: string, limit: number, trx: Executor = db) =>
  deleted(
    await trx
      .deleteFrom('token_reads')
      .where((eb) =>
        eb(
          eb.refTuple('day', 'principal_key'),
          'in',
          eb
            .selectFrom('token_reads')
            .select(['day', 'principal_key'])
            .where('day', '<', dateParam(beforeDay))
            .limit(limit)
            .$asTuple('day', 'principal_key'),
        ),
      )
      .executeTakeFirstOrThrow(),
  );

/** Deletes up to `limit` per-version buckets older than `beforeDay`; returns how many went. */
export const pruneSchemaVersionReads = async (beforeDay: string, limit: number, trx: Executor = db) =>
  deleted(
    await trx
      .deleteFrom('schema_version_reads')
      .where((eb) =>
        eb(
          eb.refTuple('day', 'site_id', 'principal_key', 'schema_version'),
          'in',
          eb
            .selectFrom('schema_version_reads')
            .select(['day', 'site_id', 'principal_key', 'schema_version'])
            .where('day', '<', dateParam(beforeDay))
            .limit(limit)
            .$asTuple('day', 'site_id', 'principal_key', 'schema_version'),
        ),
      )
      .executeTakeFirstOrThrow(),
  );
