import type { RawBuilder } from 'kysely';

/**
 * The SQL a content dialect owns (ADR 0001, "D2: as built"). The compiler and the index builder ask the
 * dialect for every database-specific fragment, so the shape of a query (and its plan) is decided once in
 * `compile.ts`, `sort.ts`, `policy.ts` and `expressions.ts`, and only its spelling differs per database.
 *
 * Inputs are already safe: field, model and index identifiers are checked by `expressions.ts` before a
 * dialect sees them (stable IDs, deterministic index names), and every value is a bound parameter.
 */
export type ContentDialectName = 'postgres' | 'sqlite' | 'mysql';

/** How a scalar value compares: text (dates are ISO text), numeric, or boolean. */
export type ValueCast = 'text' | 'numeric' | 'boolean';

/** Element type of a bound list (`oneOf`). */
export type ListElement = 'uuid' | 'text' | 'timestamp';

/** Case-sensitive text matches; `$containsi` is `containsInsensitive`. */
export type TextMatchOperator = '$contains' | '$notContains' | '$startsWith' | '$endsWith';

/** What equality needs to know about a top-level field. */
export type EqualityTarget = {
  fieldId: string;
  /** The value cast of a scalar type; null for non-scalar single values (one relation, one media asset). */
  cast: ValueCast | null;
  /** The field holds a list: equality means "contains". */
  list: boolean;
  /** decimal and biginteger: JSON strings that compare numerically. */
  numericString: boolean;
  /**
   * A single-valued scalar field with a B-tree expression index (`hasFieldIndex`): PostgreSQL compares on the
   * index expression instead of containment, so the index and its statistics serve the filter.
   */
  indexed: boolean;
};

/** A field index, with its parts already built by `expressions.ts`. */
export type FieldIndexDefinition = {
  name: string;
  table: string;
  /** `site_id[, locale], state` as SQL. */
  leading: RawBuilder<unknown>;
  /** The field's value expression: the same one queries use. */
  expression: RawBuilder<unknown>;
  modelIdColumn: string;
  /** The model ID as a literal (partial-index predicates only match literals). */
  modelId: RawBuilder<unknown>;
  /** Whether `leading` includes the locale (localized models). */
  localized: boolean;
  /** How the indexed value compares. */
  cast: ValueCast;
  /** decimal and biginteger (JSON strings compared as numbers). */
  numericString: boolean;
};

/**
 * One workspace's published revisions as of one of its numbers: one model, or every member of a family read
 * (as literals) that is read from there.
 */
export type SnapshotArm = {
  siteId: string;
  modelIds: readonly RawBuilder<unknown>[];
  seq: number;
};

/**
 * The snapshot CTE's inputs (`compile.ts`): one arm per (workspace, number) the read's members come from. A
 * read of one workspace has one; a read that includes shared entries (plan shared-content, D3) adds one per
 * home, at the home's number the reader's number links to. Never empty.
 */
export type SnapshotSource = {
  name: string;
  arms: readonly SnapshotArm[];
};

/**
 * The IDs a reference field (relation or media) stores: `from` is a FROM item aliased `v` that reads the head
 * `h` of the enclosing query, and `matches(column)` whether a UUID column holds one of them (used in a nested
 * subquery that reads `v`).
 */
export type ReferenceIds = {
  from: RawBuilder<unknown>;
  matches: (column: RawBuilder<unknown>) => RawBuilder<unknown>;
};

export type ContentSqlDialect = {
  name: ContentDialectName;

  /** A UUID parameter. */
  uuid: (value: string) => RawBuilder<unknown>;
  /** A timestamp parameter from a canonical ISO-8601 UTC string, comparable with timestamp columns. */
  timestamp: (value: string) => RawBuilder<unknown>;
  /** A boolean (row-filter constants). */
  bool: (value: boolean) => RawBuilder<unknown>;
  /** `column` is one of `values`, bound as one parameter whatever the list length. */
  oneOf: (
    column: RawBuilder<unknown>,
    values: readonly string[],
    element: ListElement,
  ) => RawBuilder<boolean>;

  /**
   * A top-level scalar field cast for comparison and sorting: the expression field indexes are built on.
   * `numericString` (decimal, biginteger) lets a database compare those more exactly than other numbers.
   */
  fieldValue: (fieldId: string, cast: ValueCast, numericString?: boolean) => RawBuilder<unknown>;
  /** A top-level field as text, uncast. */
  fieldText: (fieldId: string) => RawBuilder<unknown>;
  /** A top-level field's raw JSON. */
  fieldJson: (fieldId: string) => RawBuilder<unknown>;
  /** A comparison value cast the way `fieldValue` casts the stored value. */
  castParameter: (value: unknown, cast: ValueCast, numericString?: boolean) => RawBuilder<unknown>;

  /** Equality (lists: membership). False, never null, for a missing value, except numeric strings. */
  fieldEquals: (target: EqualityTarget, value: unknown) => RawBuilder<unknown>;
  /** The value is missing: absent, null, "" or []. */
  fieldMissing: (fieldId: string) => RawBuilder<unknown>;
  /** Case-sensitive contains / starts with / ends with / does not contain. */
  textMatch: (fieldId: string, operator: TextMatchOperator, text: string) => RawBuilder<unknown>;
  /** Case-insensitive contains (`$containsi`, search). */
  containsInsensitive: (fieldId: string, text: string) => RawBuilder<unknown>;

  /** The position of `column` in the locale chain (lower = preferred). */
  localeRank: (chain: readonly string[], column: RawBuilder<unknown>) => RawBuilder<unknown>;
  /** ORDER BY direction. Nullable sort keys put missing values last ascending and first descending. */
  sortDirection: (direction: 'asc' | 'desc', nullable: boolean) => RawBuilder<unknown>;
  /**
   * The whole ORDER BY term, where a database needs more than a direction for PostgreSQL's NULL placement
   * (MySQL: `(expr is null), expr`). Absent: `<expression> <sortDirection>`.
   */
  sortTerm?: (
    expression: RawBuilder<unknown>,
    direction: 'asc' | 'desc',
    nullable: boolean,
  ) => RawBuilder<unknown>;
  /**
   * `with <name> as (published revisions of each arm's models as of its sequence, unioned) ` (note the
   * trailing space).
   */
  snapshotCte: (source: SnapshotSource) => RawBuilder<unknown>;
  /** The SELECT of one arm, for a FROM item (a relation's target model, read as of the same sequence). */
  snapshotRows: (arm: SnapshotArm) => RawBuilder<unknown>;
  /** The IDs a top-level relation or media field stores (`list`: an array of IDs; else one ID). */
  referenceIds: (fieldId: string, list: boolean) => ReferenceIds;

  /**
   * The column a field index is built on, where the database indexes a generated column rather than the
   * expression (MySQL: an invisible virtual column, added before the index and dropped after it, so the index
   * builds online). Queries keep using the expression; the database matches it to the column.
   */
  fieldIndexColumn?: {
    add: (index: FieldIndexDefinition) => RawBuilder<unknown>;
    drop: (indexName: string) => RawBuilder<unknown>;
  };
  /** Builds a field index without blocking writers where the database can. */
  createFieldIndex: (index: FieldIndexDefinition) => RawBuilder<unknown>;
  /** Extended statistics on the value expression; null where the database has none. */
  createFieldStatistics: (
    name: string,
    expression: RawBuilder<unknown>,
    table: string,
  ) => RawBuilder<unknown> | null;
  dropFieldIndex: (name: string) => RawBuilder<unknown>;
  dropFieldStatistics: (name: string) => RawBuilder<unknown> | null;
  /** Refreshes planner statistics of a table. */
  analyze: (table: string) => RawBuilder<unknown>;
};
