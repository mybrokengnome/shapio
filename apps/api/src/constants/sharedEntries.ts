/**
 * Shared entries (plan shared-content, ADR 0017): a shared content type with a home workspace, whose entries
 * every workspace reads and links to. The migration keeps its own copies of the job and event names
 * (`20261204120000_shared_entries`); `sharedEntries.test.ts` keeps them equal.
 */

/** The job that gives reading workspaces a snapshot number after a home's shared entries changed. */
export const SHARED_ENTRIES_FAN_OUT_JOB = 'sharedEntries.fanOut';

/** One fan-out job per home number (`jobs.idempotency_key`); a run links to the home's latest number. */
export const sharedEntriesFanOutJobKey = (homeSiteId: string, seq: number): string =>
  `${SHARED_ENTRIES_FAN_OUT_JOB}:${homeSiteId}:${seq}`;

/** The webhook event a reading workspace gets when a home's shared entries changed. */
export const SHARED_ENTRIES_CHANGED_EVENT = 'shared_entries.changed';

/** `publication_snapshots.source` of a number the fan-out took on a reading workspace. */
export const SHARED_SNAPSHOT_SOURCE = 'shared';

/** Error codes of the feature. */
export const SHARED_ENTRY_ERRORS = {
  /** 403: a write to an entry of a type whose home is another workspace. */
  homeOnly: 'SHARED_ENTRY_HOME_ONLY',
  /** 409: setting, moving, or clearing a home while entries elsewhere hold it back. */
  homeInUse: 'HOME_IN_USE',
  /**
   * 403: the caller may not read and publish the type in the workspace whose entries a home change would
   * publish to every workspace (the new home), or withdraw from them (the home being cleared).
   */
  homeForbidden: 'HOME_FORBIDDEN',
  /** 400: a home on a component, an interface, or a child kind. */
  homeNotAllowed: 'HOME_NOT_ALLOWED',
  /** `SCHEMA_INVALID` issue: a homed type must stay shared with every workspace. */
  homeRequiresShared: 'HOME_REQUIRES_SHARED',
} as const;
