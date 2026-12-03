import { isModelDefinition } from '@shapio/schema';
import {
  NO_LINKED_SEQ,
  type HeadSource,
  type MemberRead,
  type MemberReads,
} from '../content/compiler/compile.js';
import { liveHomes } from '../content/homes.js';
import type { Database } from '../db/index.js';
import * as sharedEntriesRepository from '../repositories/sharedEntries.js';
import * as sitesRepository from '../repositories/sites.js';
import { familyHomesAtVersion } from '../schema/lens/views.js';
import type { SchemaById } from '../schema/snapshot.js';

/**
 * Where a read in one workspace finds each model's entries (plan shared-content, D2 and D3): the one resolver
 * every read path asks, once per request. A reader in workspace B reads its own entries, plus the published
 * entries of homed types from their homes, and nothing else of another workspace.
 *
 * - Live reads (heads): a type homed in another workspace is read from the home's published heads, whatever
 *   B's read asked for (drafts never leave the home). Computed from the request's schema view, no query.
 * - Pinned reads (`?snapshot=N`): the source is decided from history. The schema version live at B's N says
 *   which types were homed then and where (`schema_activations`, cached with the lens history); such a type
 *   is read from its home's log at the home number B's N links to (`shared_content_links`), or not at all
 *   when none is linked. Every other type is read from B's own log at N, exactly as before.
 *
 * The result lists only the models read from elsewhere (`MemberReads`); a read that leaves it out reads every
 * model from its own workspace and finds no shared entries: the failure is closed. The live plan and the
 * "homed elsewhere" checks live in `content/homes.ts`, which the content layer reads too.
 */

const NONE: MemberReads = new Map();

/**
 * The homes of a pinned read of `siteId` at `seq`. One statement for the number's schema version and links;
 * the version's homes come from the lens history cache, read only when B's N links to any home. Without a
 * link B saw no shared entries at N, and B's own log holds none of a type while it is homed elsewhere (a home
 * is refused while another workspace holds live entries, and B never writes them), so reading B's log alone
 * is exact.
 */
const pinnedHomes = async (
  db: Database,
  snapshot: SchemaById,
  siteId: string,
  seq: number,
): Promise<MemberReads> => {
  const sources = await sharedEntriesRepository.findPinnedSources(siteId, seq, db);
  if (!sources || sources.homeSeqs.size === 0 || sources.schemaVersion === null) {
    return NONE;
  }
  const homesThen = await familyHomesAtVersion(db, siteId, sources.schemaVersion);
  const reads = new Map<string, MemberRead>();
  for (const { definition } of snapshot.definitions) {
    if (!isModelDefinition(definition)) {
      continue;
    }
    // A home is set on the family root: a kind reads where its family's entries were at N, with the family
    // as it was then (a kind that joined or left a homed family since is placed where it was).
    const home = homesThen.get(definition.id);
    if (home !== undefined && home !== siteId) {
      reads.set(definition.id, {
        siteId: home,
        source: { kind: 'snapshot', seq: sources.homeSeqs.get(home) ?? NO_LINKED_SEQ },
      });
    }
  }
  return reads.size > 0 ? reads : NONE;
};

/** What a read needs to resolve its homes. */
export type HomesInput = { db: Database; snapshot: SchemaById; siteId: string };

/** The members a read of `input.siteId` with this source reads from another workspace (see above). */
export const homesFor = (input: HomesInput, source: HeadSource): Promise<MemberReads> =>
  source.kind === 'heads'
    ? Promise.resolve(liveHomes(input.snapshot, input.siteId))
    : pinnedHomes(input.db, input.snapshot, input.siteId, source.seq);

/** The home workspace as admin responses name it (plan shared-content, §4): its ID, key, and name. */
export type SharedHomeRef = { siteId: string; key: string; name: string };

/** A home workspace by ID. A home cannot be deleted while it is one (D9), so it is always there. */
export const sharedHomeRef = async (db: Database, siteId: string): Promise<SharedHomeRef> => {
  const site = await sitesRepository.findById(siteId, db);
  if (!site) {
    throw new Error(`Home workspace ${siteId} not found`);
  }
  return { siteId, key: site.key, name: site.name };
};
