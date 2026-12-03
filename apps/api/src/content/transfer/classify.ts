import { canonicalJson } from '@shapio/schema';
import type { TargetHeadRow } from '../../repositories/transferImport.js';
import type { SchemaSnapshot } from '../../schema/snapshot.js';
import { homedElsewhere } from '../homes.js';
import { resolveModelById } from '../model.js';
import type { EntryRecord, HeadRecordInBundle } from './format.js';

/**
 * How an import treats one bundle entry against the target (package L). Entries are matched by stable ID.
 * - `added`: the target has no such entry.
 * - `unchanged`: every head matches (same revision, same data, same set of locales and states).
 * - `updated`: the target's heads are all states the bundle knows (a revision in the bundle's history, with
 *   no autosaved changes on top), so moving them to the bundle's heads loses nothing: a fast-forward.
 * - `conflict`: the entry's content type keeps its entries in another workspace (`sharedEntryHome`, plan
 *   shared-content D9: shared entries are imported into their home only; decided from the model alone, before
 *   anything about the ID, so it says nothing about other workspaces), the ID belongs to an entry of another
 *   workspace (`otherWorkspace`, saying nothing more about it: ADR 0011), a revision ID is already another entry's (`revisionCollision`), the
 *   target changed the entry in a way the bundle does not know, the entry belongs to another model, or it
 *   was deleted on the target. An import refuses conflicts, like `schema apply`.
 */
export type EntryClassification =
  | { kind: 'added' }
  | { kind: 'unchanged' }
  | { kind: 'updated' }
  | { kind: 'conflict'; reason: EntryConflictReason; detail?: string };

export type EntryConflictReason =
  | 'sharedEntryHome'
  | 'otherWorkspace'
  | 'revisionCollision'
  | 'otherModel'
  | 'deletedOnTarget'
  | 'changedOnTarget';

type TargetEntry = { site_id: string; model_id: string; deleted_at: Date | null };

/** All an import says about an ID another workspace holds (ADR 0011: no oracle for the other workspace). */
export const OTHER_WORKSPACE_DETAIL = 'this ID is in use in another workspace';

/** All an import says about an entry of a type whose entries live in another workspace (plan shared-content D9). */
export const SHARED_ENTRY_HOME_DETAIL = 'Shared entries are edited in their home workspace';

/**
 * Where the import writes: its site, and the entry each of the bundle entry's revision IDs has on this instance.
 * `homeOf`: the home workspace of each model on the target (`SchemaById.homeOf`), null when it has none.
 */
export type ImportScope = {
  siteId: string;
  revisionEntries: ReadonlyMap<string, string>;
  homeOf?: (modelId: string) => string | null;
};

/**
 * What an entry row of `modelId` names for the import's insert guard (`transferImportRepository.insertEntries`):
 * its family's root and the model and its ancestors at the versions `snapshot` read (empty when it lacks it).
 */
export const importedFamilyOf = (snapshot: SchemaSnapshot, modelId: string) => {
  const model = resolveModelById(snapshot, modelId);
  return {
    rootModelId: snapshot.rootOf(modelId),
    family: model
      ? [
          { modelId, version: model.version },
          ...[...model.ancestors].map(([id, ancestor]) => ({ modelId: id, version: ancestor.version })),
        ]
      : [],
  };
};

/** Every revision ID the entry would write or point a head at. */
export const revisionIdsOf = (entry: Pick<EntryRecord, 'revisions' | 'heads'>): string[] => [
  ...entry.revisions.map((revision) => revision.id),
  ...entry.heads.map((head) => head.revisionId),
];

const headKey = (head: { locale: string; state: string }) => `${head.locale}:${head.state}`;

const sameData = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);

const headMatches = (target: TargetHeadRow, bundle: HeadRecordInBundle) =>
  target.revision_id === bundle.revisionId &&
  (target.autosaved_at === null) === (bundle.autosavedAt === null) &&
  sameData(target.data, bundle.data);

const collidingRevision = (entry: Pick<EntryRecord, 'id' | 'revisions' | 'heads'>, scope: ImportScope) =>
  revisionIdsOf(entry).find((id) => {
    const owner = scope.revisionEntries.get(id);
    return owner !== undefined && owner !== entry.id;
  });

export const classifyEntry = (
  entry: Pick<EntryRecord, 'id' | 'modelId' | 'revisions' | 'heads'>,
  target: TargetEntry | undefined,
  targetHeads: readonly TargetHeadRow[],
  scope: ImportScope,
): EntryClassification => {
  if (scope.homeOf && homedElsewhere({ homeOf: scope.homeOf }, scope.siteId, entry.modelId)) {
    // From the model alone, before the ID is looked at: whatever exists elsewhere, the answer is the same.
    return { kind: 'conflict', reason: 'sharedEntryHome', detail: SHARED_ENTRY_HOME_DETAIL };
  }
  if (target && target.site_id !== scope.siteId) {
    // Before any other check: the details of another workspace's entry are not this import's to see.
    return { kind: 'conflict', reason: 'otherWorkspace', detail: OTHER_WORKSPACE_DETAIL };
  }
  const collision = collidingRevision(entry, scope);
  if (collision !== undefined) {
    return {
      kind: 'conflict',
      reason: 'revisionCollision',
      detail: `revision ${collision} is in use by another entry`,
    };
  }
  if (!target) {
    return { kind: 'added' };
  }
  if (target.model_id !== entry.modelId) {
    return {
      kind: 'conflict',
      reason: 'otherModel',
      detail: `the target entry belongs to model ${target.model_id}`,
    };
  }
  if (target.deleted_at !== null) {
    return { kind: 'conflict', reason: 'deletedOnTarget' };
  }
  const bundleHeads = new Map(entry.heads.map((head) => [headKey(head), head]));
  const unchanged =
    targetHeads.length === bundleHeads.size &&
    targetHeads.every((head) => {
      const bundle = bundleHeads.get(headKey(head));
      return bundle !== undefined && headMatches(head, bundle);
    });
  if (unchanged) {
    return { kind: 'unchanged' };
  }
  const known = new Set(revisionIdsOf(entry));
  const unknown = targetHeads.find((head) => {
    const bundle = bundleHeads.get(headKey(head));
    if (bundle && headMatches(head, bundle)) {
      return false;
    }
    // An autosave holds changes no revision records, so only an identical head is safe to replace.
    return head.autosaved_at !== null || !known.has(head.revision_id);
  });
  return unknown
    ? {
        kind: 'conflict',
        reason: 'changedOnTarget',
        detail: `the target's ${unknown.locale} ${unknown.state} version is not in the bundle`,
      }
    : { kind: 'updated' };
};
