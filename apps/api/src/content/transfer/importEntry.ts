import type { Transaction } from 'kysely';
import type { Database } from '../../db/index.js';
import { isUniqueViolation } from '../../db/sql/errors.js';
import type { DB } from '../../db/types.js';
import { AppError } from '../../helpers/appError.js';
import type { Principal } from '../../permissions/types.js';
import * as entryHeadsRepository from '../../repositories/entryHeads.js';
import * as publicationsRepository from '../../repositories/publications.js';
import * as transferImportRepository from '../../repositories/transferImport.js';
import type { TargetHeadRow } from '../../repositories/transferImport.js';
import type { SchemaSnapshot } from '../../schema/snapshot.js';
import * as mediaReferencesService from '../../services/mediaReferences.js';
import { schemaChanged } from '../errors.js';
import { homedElsewhere } from '../homes.js';
import { componentLookupOf } from '../itemIds.js';
import { resolveModelById, type ContentModel } from '../model.js';
import { buildValidator } from '../validator/index.js';
import { contentInvalid } from '../validator/issues.js';
import { syncEntryUniqueValues, syncHeadDerivations, type WriteContext } from '../write/heads.js';
import { findTargetIssues, relationTargetIdsOf } from '../write/references.js';
import { runEntryWrite } from '../write/transaction.js';
import { assertBundleItemIds } from './bundleItemIds.js';
import { classifyEntry, importedFamilyOf, revisionIdsOf, SHARED_ENTRY_HOME_DETAIL } from './classify.js';
import type { EntryRecord, HeadRecordInBundle } from './format.js';

/**
 * Imports one bundle entry in one transaction under the transitional write policy (ADR 0002): revisions
 * with their IDs, then every head exactly as exported, with relation edges, media references, the unique
 * registry and the publication log maintained by the same primitives as any save or publish. Heads are
 * validated against the target's active model first (the bundle is untrusted input); a conflicting or
 * invalid entry throws an AppError and nothing of it is written.
 */
export type EntryOutcome = 'added' | 'updated' | 'unchanged';

export const entryConflict = (entryId: string, reason: string, detail?: string) =>
  new AppError(409, 'TRANSFER_ENTRY_CONFLICT', detail ?? reason, { entryId, reason });

const unknownModel = (entry: EntryRecord) =>
  new AppError(422, 'TRANSFER_UNKNOWN_MODEL', `Model ${entry.modelId} does not exist on the target`, {
    entryId: entry.id,
  });

const headKey = (head: { locale: string; state: string }) => `${head.locale}:${head.state}`;

/**
 * Validates every head and collects their targets. Required values are not checked: a draft may lack one
 * (like an autosave), and so may a published version since a field was made required while entries had no
 * value (ADR 0002 amendment 2026-10-29); the target lists those in its Inbox like the source did.
 */
const validateHeads = (snapshot: SchemaSnapshot, model: ContentModel, entry: EntryRecord) => {
  const validator = buildValidator(snapshot, model);
  return entry.heads.map((head) => {
    const outcome = validator.validate(head.data, { skipRequired: true });
    if (outcome.issues.length > 0) {
      throw contentInvalid(
        outcome.issues.map((issue) => ({ ...issue, path: `/${head.locale}/${head.state}${issue.path}` })),
      );
    }
    return { head, outcome };
  });
};

/**
 * Inserts the bundle's revisions the entry does not have yet. `classifyEntry` already refused IDs held by
 * another entry; one created since (by a concurrent write) fails the insert and is the same conflict.
 */
const writeRevisions = async (
  trx: Transaction<DB>,
  model: ContentModel,
  entry: EntryRecord,
  revisionEntries: ReadonlyMap<string, string>,
) => {
  for (const revision of entry.revisions) {
    if (revisionEntries.get(revision.id) === entry.id) {
      // Revisions are immutable and keep their IDs: the entry's own revision is the same revision.
      continue;
    }
    try {
      await transferImportRepository.insertRevision(
        {
          id: revision.id,
          entryId: entry.id,
          locale: revision.locale,
          // History keeps its data; its schema provenance on this instance is the model's active revision.
          schemaRevisionId: model.revisionId,
          data: revision.data,
          reason: revision.reason,
          parentRevisionId: revision.parentRevisionId,
          createdAt: revision.createdAt,
        },
        trx,
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw entryConflict(
          entry.id,
          'revisionCollision',
          `revision ${revision.id} is in use by another entry`,
        );
      }
      throw error;
    }
  }
};

type PublicationStep = { siteId: string; seq: number | undefined };

const nextSeqOnce = async (trx: Transaction<DB>, step: PublicationStep) => {
  step.seq ??= await publicationsRepository.nextSeq(trx, step.siteId, { source: 'import' });
  return step.seq;
};

const writeHead = async (
  write: WriteContext,
  entry: EntryRecord,
  head: HeadRecordInBundle,
  data: Record<string, unknown>,
  existing: TargetHeadRow | undefined,
  step: PublicationStep,
) => {
  const record = {
    entryId: entry.id,
    modelId: entry.modelId,
    locale: head.locale,
    state: head.state,
    revisionId: head.revisionId,
    data,
    autosavedAt: head.autosavedAt,
    version: head.version,
    createdAt: head.createdAt,
    updatedAt: head.updatedAt,
  };
  if (existing) {
    await transferImportRepository.moveHead(record, write.trx);
  } else {
    await transferImportRepository.insertHead(record, write.trx);
  }
  await syncHeadDerivations(write, { entryId: entry.id, locale: head.locale, state: head.state }, data);
  if (head.state === 'published' && existing?.revision_id !== head.revisionId) {
    const seq = await nextSeqOnce(write.trx, step);
    await publicationsRepository.close(entry.id, head.locale, seq, write.trx);
    await publicationsRepository.open(
      {
        entryId: entry.id,
        modelId: entry.modelId,
        locale: head.locale,
        revisionId: head.revisionId,
        seq,
        now: new Date(head.publishedAt ?? head.updatedAt),
      },
      write.trx,
    );
  }
};

/** Heads the target has and the bundle does not (a fast-forward to an unpublished or removed locale). */
const removeHead = async (
  write: WriteContext,
  entryId: string,
  head: TargetHeadRow,
  step: PublicationStep,
) => {
  const state = head.state as 'draft' | 'published';
  await entryHeadsRepository.remove(entryId, head.locale, state, write.trx);
  await mediaReferencesService.removeReferences(write.trx, { entryId, locale: head.locale, state });
  if (state === 'published') {
    await publicationsRepository.close(entryId, head.locale, await nextSeqOnce(write.trx, step), write.trx);
  }
};

export type EntryImportContext = { db: Database; actor: Principal; siteId: string };

export const importEntry = async (
  context: EntryImportContext,
  snapshot: SchemaSnapshot,
  entry: EntryRecord,
): Promise<EntryOutcome> => {
  const model = resolveModelById(snapshot, entry.modelId);
  if (!model) {
    throw unknownModel(entry);
  }
  // Shared entries are imported into their home only (plan shared-content D9): refused before any row is
  // written, so no entry row of a homed type ever lands in another workspace.
  if (homedElsewhere(snapshot, context.siteId, entry.modelId)) {
    throw entryConflict(entry.id, 'sharedEntryHome', SHARED_ENTRY_HOME_DETAIL);
  }
  // Item IDs are taken as the bundle states them, or the entry is refused (never renewed by position).
  assertBundleItemIds(model, entry, componentLookupOf(model.components));
  const validated = validateHeads(snapshot, model, entry);
  const locales = [...new Set(entry.heads.map((head) => head.locale))];
  return runEntryWrite(context.db, model, context.siteId, locales, async (trx) => {
    const write: WriteContext = { trx, siteId: context.siteId, model, actor: context.actor, now: new Date() };
    let target = await transferImportRepository.lockEntry(entry.id, trx);
    if (!target) {
      // Normally created by the job's entries pass (with its owner); this covers a single-entry retry.
      const refused = await transferImportRepository.insertEntries(
        context.siteId,
        [{ ...entry, ...importedFamilyOf(snapshot, entry.modelId), ownerAppUserId: null }],
        trx,
      );
      // A home or scope set since this snapshot was read: the database's answer wins.
      // The family changed since this snapshot: the job reads the schema again and retries the entry.
      if (refused.moved.has(entry.id)) {
        throw schemaChanged();
      }
      if (refused.homedElsewhere.has(entry.id)) {
        throw entryConflict(entry.id, 'sharedEntryHome', SHARED_ENTRY_HOME_DETAIL);
      }
      if (refused.outOfScope.has(entry.id)) {
        throw unknownModel(entry);
      }
      target = await transferImportRepository.lockEntry(entry.id, trx);
    }
    const heads = await transferImportRepository.lockHeads(entry.id, trx);
    const revisionEntries = await transferImportRepository.findRevisionEntries(revisionIdsOf(entry), trx);
    const classification = classifyEntry(entry, target, heads, {
      siteId: context.siteId,
      revisionEntries,
      homeOf: snapshot.homeOf,
    });
    if (classification.kind === 'conflict') {
      throw entryConflict(entry.id, classification.reason, classification.detail);
    }
    if (classification.kind === 'unchanged') {
      return 'unchanged';
    }
    const targetIssues = await findTargetIssues(
      trx,
      {
        relations: validated.flatMap(({ outcome }) => outcome.relations),
        media: validated.flatMap(({ outcome }) => outcome.media),
        // A link to a shared entry is valid when the entry is in its home here (plan shared-content D8, D9).
        homeOf: snapshot.homeOf,
      },
      {
        siteId: context.siteId,
        lock: true,
        // As a normal write: a link the entry here does not hold yet must point at a shared entry with a
        // published version; one it already holds stays valid. Refused links read as missing targets.
        existingTargets: new Set(heads.flatMap((head) => [...relationTargetIdsOf(model, head.data)])),
      },
    );
    if (targetIssues.length > 0) {
      throw contentInvalid(targetIssues);
    }
    await writeRevisions(trx, model, entry, revisionEntries);
    const existing = new Map(heads.map((head) => [headKey(head), head]));
    const step: PublicationStep = { siteId: context.siteId, seq: undefined };
    for (const { head, outcome } of validated) {
      const current = existing.get(headKey(head));
      existing.delete(headKey(head));
      if (
        current?.revision_id === head.revisionId &&
        (current.autosaved_at === null) === (head.autosavedAt === null)
      ) {
        // Same revision: only autosaved data could differ, and classify() allowed that only when equal.
        continue;
      }
      await writeHead(write, entry, head, outcome.data, current, step);
    }
    for (const leftover of existing.values()) {
      await removeHead(write, entry.id, leftover, step);
    }
    await syncEntryUniqueValues(write, entry.id);
    await transferImportRepository.setEntryUpdatedAt(entry.id, entry.updatedAt, trx);
    return heads.length === 0 ? 'added' : 'updated';
  });
};
