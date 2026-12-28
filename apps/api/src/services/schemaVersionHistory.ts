import * as apiTokensRepository from '../repositories/apiTokens.js';
import * as usageRepository from '../repositories/usage.js';
import { TOKEN_PRINCIPAL_PREFIX } from '../usage/keys.js';
import type { SiteRef } from './actorContext.js';
import { windowStartDay } from './usage.js';

type VersionReader = {
  /** `token:<id>`, `app_users` or `anonymous`. */
  principalKey: string;
  /** The API token's name (tokens only, while the token exists). */
  tokenName?: string;
  /** The token is pinned to this version now. */
  pinned: boolean;
  /** Requests served at this version in the kept window. */
  reads: number;
  /** The last of them; null for a pinned token that has not read at its pin yet. */
  lastReadAt: Date | null;
};

type VersionHistory = {
  schemaVersion: number;
  current: boolean;
  /** The latest request served at this version; null when only an unread pinned token is on it. */
  lastReadAt: Date | null;
  readers: VersionReader[];
};

type SchemaVersionHistory = {
  currentVersion: number;
  retentionDays: number;
  /** Newest version first. */
  versions: VersionHistory[];
};

const latestOf = (readers: readonly VersionReader[]): Date | null =>
  readers.reduce<Date | null>(
    (latest, reader) =>
      reader.lastReadAt !== null && (latest === null || reader.lastReadAt > latest)
        ? reader.lastReadAt
        : latest,
    null,
  );

/** Most recent first; unread pinned tokens last, by name. */
const byLastRead = (a: VersionReader, b: VersionReader): number =>
  (b.lastReadAt?.getTime() ?? -1) - (a.lastReadAt?.getTime() ?? -1) ||
  (a.tokenName ?? a.principalKey).localeCompare(b.tokenName ?? b.principalKey);

/**
 * Every schema version requests on `site` were served at in the last `retentionDays` days (named, or a token's
 * pin), with who made them; plus versions live tokens on the workspace (network tokens included) are pinned
 * to and have not read at yet. Requests that name no version follow the current one and are not here.
 */
export const schemaVersionHistory = async (
  site: SiteRef,
  currentVersion: number,
  retentionDays: number,
): Promise<SchemaVersionHistory> => {
  const [rows, pins] = await Promise.all([
    usageRepository.schemaVersionReadsSince(site.id, windowStartDay(retentionDays)),
    apiTokensRepository.listPinned([site.id], new Date()),
  ]);
  const pinOf = new Map(pins.map((pin) => [`${TOKEN_PRINCIPAL_PREFIX}${pin.id}`, pin]));
  const byVersion = new Map<number, VersionReader[]>();
  const readersOf = (version: number) => {
    const readers = byVersion.get(version) ?? [];
    byVersion.set(version, readers);
    return readers;
  };
  for (const row of rows) {
    readersOf(row.schemaVersion).push({
      principalKey: row.principalKey,
      ...(row.tokenName !== null ? { tokenName: row.tokenName } : {}),
      pinned: pinOf.get(row.principalKey)?.pinnedSchemaVersion === row.schemaVersion,
      reads: row.reads,
      lastReadAt: row.lastReadAt,
    });
  }
  for (const [principalKey, pin] of pinOf) {
    const readers = readersOf(pin.pinnedSchemaVersion);
    if (!readers.some((reader) => reader.principalKey === principalKey)) {
      readers.push({ principalKey, tokenName: pin.name, pinned: true, reads: 0, lastReadAt: null });
    }
  }
  const versions = [...byVersion.entries()]
    .sort(([a], [b]) => b - a)
    .map(([schemaVersion, readers]) => ({
      schemaVersion,
      current: schemaVersion === currentVersion,
      lastReadAt: latestOf(readers),
      readers: readers.sort(byLastRead),
    }));
  return { currentVersion, retentionDays, versions };
};
