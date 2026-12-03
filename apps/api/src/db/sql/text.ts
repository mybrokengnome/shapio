import { sql, type Expression, type RawBuilder } from 'kysely';
import { isMysql, isSqlite } from '../dialect.js';

/**
 * Text primitives (dialect boundary). Pattern matching takes the caller's plain text and does the
 * escaping here, because LIKE escapes differ per dialect (PostgreSQL escapes with a backslash by default).
 * SQLite avoids LIKE entirely: it compares with `instr`/`substr`, which need no escaping, and folds case with
 * `shapio_fold` (JavaScript's Unicode `toLowerCase`, registered on every connection). MySQL compares text in
 * the binary `utf8mb4_0900_bin` collation (case-sensitive) and folds with its Unicode-aware `lower()`.
 */

/** Escapes LIKE wildcards (`%`, `_`) and the escape character itself (PostgreSQL's default, `\`). */
const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');

/** MySQL: `!` as the LIKE escape character (a backslash would also be a string-literal escape there). */
const escapeMysqlLike = (text: string) => text.replace(/[!%_]/g, '!$&');

type Text = Expression<string | null> | RawBuilder<unknown>;

/** The text matches of one dialect, for these primitives and the content compiler (`content/compiler/dialect/`). */
export type TextMatches = {
  /** `value` contains `text`, ignoring case (Unicode-aware folding); false for null. */
  containsInsensitive: (value: Text, text: string) => RawBuilder<boolean>;
  /** `value` contains `text` (case-sensitive); false for null. */
  contains: (value: Text, text: string) => RawBuilder<boolean>;
  /** `value` (null read as empty text) does not contain `text` (case-sensitive). */
  notContains: (value: Text, text: string) => RawBuilder<boolean>;
  /** `value` starts with `prefix` (case-sensitive); false for null. */
  startsWith: (value: Text, prefix: string) => RawBuilder<boolean>;
  /** `value` ends with `suffix` (case-sensitive); false for null. */
  endsWith: (value: Text, suffix: string) => RawBuilder<boolean>;
};

/** PostgreSQL: `like` and `ilike` with the pattern escaped and bound. */
export const postgresTextMatches: TextMatches = {
  containsInsensitive: (value, text) => sql<boolean>`(${value} ilike ${`%${escapeLike(text)}%`})`,
  contains: (value, text) => sql<boolean>`(${value} like ${`%${escapeLike(text)}%`})`,
  notContains: (value, text) => sql<boolean>`(coalesce(${value}, '') not like ${`%${escapeLike(text)}%`})`,
  startsWith: (value, prefix) => sql<boolean>`(${value} like ${`${escapeLike(prefix)}%`})`,
  endsWith: (value, suffix) => sql<boolean>`(${value} like ${`%${escapeLike(suffix)}`})`,
};

/**
 * MySQL: `like … escape '!'`, case-sensitive in the binary `utf8mb4_0900_bin` collation (NO PAD: trailing spaces
 * count); `locate(lower($1), lower(value)) > 0` ignoring case.
 */
export const mysqlTextMatches: TextMatches = {
  containsInsensitive: (value, text) => sql<boolean>`(locate(lower(${text}), lower(${value})) > 0)`,
  contains: (value, text) => sql<boolean>`(${value} like ${`%${escapeMysqlLike(text)}%`} escape '!')`,
  notContains: (value, text) =>
    sql<boolean>`(coalesce(${value}, '') not like ${`%${escapeMysqlLike(text)}%`} escape '!')`,
  startsWith: (value, prefix) => sql<boolean>`(${value} like ${`${escapeMysqlLike(prefix)}%`} escape '!')`,
  endsWith: (value, suffix) => sql<boolean>`(${value} like ${`%${escapeMysqlLike(suffix)}`} escape '!')`,
};

/**
 * SQLite: no LIKE (it folds ASCII case only). Ignoring case, `instr(shapio_fold(value), $1) > 0` with the folded
 * text bound. Case-sensitive, these primitives compare `substr` with the text (lengths counted here, in
 * characters); the content compiler matches with `instr` instead (`content/compiler/dialect/sqlite.ts`), and the
 * two answer differently for a prefix that contains U+0000, so each keeps its own.
 */
export const sqliteTextMatches: Pick<TextMatches, 'containsInsensitive' | 'startsWith' | 'endsWith'> = {
  containsInsensitive: (value, text) =>
    sql<boolean>`(instr(shapio_fold(${value}), ${text.toLowerCase()}) > 0)`,
  startsWith: (value, prefix) =>
    sql<boolean>`(substr(${value}, 1, ${sql.lit([...prefix].length)}) = ${prefix})`,
  endsWith: (value, suffix) => sql<boolean>`(substr(${value}, ${sql.lit(-[...suffix].length)}) = ${suffix})`,
};

const textMatches = () =>
  isMysql() ? mysqlTextMatches : isSqlite() ? sqliteTextMatches : postgresTextMatches;

/** `value` contains `text`, ignoring case (Unicode-aware); false for null. */
export const containsInsensitive = (value: Expression<string | null>, text: string): RawBuilder<boolean> =>
  textMatches().containsInsensitive(value, text);

/** `value` starts with `prefix` (case-sensitive); false for null. */
export const startsWith = (value: Expression<string | null>, prefix: string): RawBuilder<boolean> =>
  textMatches().startsWith(value, prefix);

/** `value` ends with `suffix` (case-sensitive); false for null. */
export const endsWith = (value: Expression<string | null>, suffix: string): RawBuilder<boolean> =>
  textMatches().endsWith(value, suffix);

/**
 * Text concatenation. Strings are bound as parameters; null in any part gives null.
 * PostgreSQL and SQLite: `a || b`. MySQL: `concat(a, b)` (`||` is OR there). Contract: the same null
 * propagation.
 */
export const concat = (...parts: ReadonlyArray<string | Expression<string | null>>): RawBuilder<string> => {
  const items = parts.map((part) => (typeof part === 'string' ? sql`${part}` : part));
  return isMysql() ? sql<string>`concat(${sql.join(items)})` : sql<string>`${sql.join(items, sql` || `)}`;
};

/**
 * The `position`th (1-based) dot-separated segment of a path; empty text when there are fewer segments.
 * PostgreSQL: `split_part(value, '.', n)`. SQLite: the same call, to a function Shapio registers on every
 * connection. MySQL: nested `substring_index`, guarded by the segment count. Contract: the same empty-text
 * result past the last segment.
 */
export const pathSegment = (value: Expression<string>, position: number): RawBuilder<string> => {
  if (isMysql()) {
    const segments = sql`(char_length(${value}) - char_length(replace(${value}, '.', '')) + 1)`;
    return sql<string>`(case when ${segments} >= ${sql.lit(position)}
      then substring_index(substring_index(${value}, '.', ${sql.lit(position)}), '.', -1) else '' end)`;
  }
  return sql<string>`split_part(${value}, '.', ${sql.lit(position)})`;
};
