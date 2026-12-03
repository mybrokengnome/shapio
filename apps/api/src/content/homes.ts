import type { Principal } from '../permissions/types.js';
import type { SchemaById } from '../schema/snapshot.js';
import type { HeadSource, MemberRead, MemberReads } from './compiler/compile.js';

/**
 * Where a workspace finds a homed type's entries (plan shared-content, D1 and D2), for the content layer and
 * the services alike. Two questions, never written out anywhere else:
 *
 * - `homeElsewhere` / `homedElsewhere`: a schema fact. The type's entries live in a home other than this
 *   workspace, so here they are read only, and only their published versions.
 * - `readsElsewhere` / `readSiteOf`: a read plan's fact (`MemberReads`). A live read's plan is `liveHomes`,
 *   which is the schema fact; a pinned read's plan comes from history (`services/sharedEntryHomes.ts`), so it
 *   can differ from today's homes.
 */

/** The home of a model's entries when it is not `siteId` (null: they are this workspace's own). */
export const homeElsewhere = (
  snapshot: Pick<SchemaById, 'homeOf'>,
  siteId: string | null,
  modelId: string,
): string | null => {
  const home = snapshot.homeOf(modelId);
  return home !== null && home !== siteId ? home : null;
};

/** Whether a model's entries live in a home workspace other than `siteId`: from there they are read only. */
export const homedElsewhere = (
  snapshot: Pick<SchemaById, 'homeOf'>,
  siteId: string | null,
  modelId: string,
): boolean => homeElsewhere(snapshot, siteId, modelId) !== null;

const NONE: MemberReads = new Map();

const PUBLISHED: HeadSource = { kind: 'heads', state: 'published' };

/** Per view and reading workspace: views are cached per schema version, so this is computed once per pair. */
const liveCache = new WeakMap<Pick<SchemaById, 'homeOf' | 'homedModelIds'>, Map<string, MemberReads>>();

/** The homed types of a view a live read in `siteId` reads from another workspace: its home's published heads. */
export const liveHomes = (
  snapshot: Pick<SchemaById, 'homeOf' | 'homedModelIds'>,
  siteId: string,
): MemberReads => {
  if (snapshot.homedModelIds.size === 0) {
    return NONE;
  }
  let bySite = liveCache.get(snapshot);
  if (!bySite) {
    bySite = new Map();
    liveCache.set(snapshot, bySite);
  }
  let homes = bySite.get(siteId);
  if (!homes) {
    const reads = new Map<string, MemberRead>();
    for (const modelId of snapshot.homedModelIds) {
      const home = homeElsewhere(snapshot, siteId, modelId);
      if (home !== null) {
        reads.set(modelId, { siteId: home, source: PUBLISHED });
      }
    }
    homes = reads.size > 0 ? reads : NONE;
    bySite.set(siteId, homes);
  }
  return homes;
};

/** The workspace a model's entries are read from: its home under `homes`, else the reader's own. */
export const readSiteOf = (homes: MemberReads | undefined, siteId: string, modelId: string): string =>
  homes?.get(modelId)?.siteId ?? siteId;

/** Whether a read plan reads a model's entries from another workspace (a homed type's, read-only there). */
export const readsElsewhere = (homes: MemberReads | undefined, modelId: string): boolean =>
  homes?.has(modelId) ?? false;

const OWNS_NOTHING: Principal = { kind: 'anonymous', siteId: null };

/**
 * The principal row rules ("own entries") are evaluated for, on a model's rows: the caller on its own
 * workspace's rows, and a principal that owns nothing on rows read from another workspace (plan
 * shared-content, D5). Admin users are instance-wide and app users' IDs are not the home's, so an ownership
 * condition never matches a home's row. Use it for row filters and row masks only, never to evaluate grants.
 */
export const rowPrincipalOf = (
  actor: Principal,
  homes: MemberReads | undefined,
  modelId: string,
): Principal => (readsElsewhere(homes, modelId) ? OWNS_NOTHING : actor);
