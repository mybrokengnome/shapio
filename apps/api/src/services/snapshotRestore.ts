import { RESTORE_MAX_ITEMS } from '../constants/publishing.js';
import { compileModelRowFilters } from '../content/compiler/policy.js';
import { resolveModelById, type ContentModel } from '../content/model.js';
import { validateRevisionData } from '../content/revisionData.js';
import { findPublishedUniqueConflicts } from '../content/unique.js';
import { buildValidator } from '../content/validator/index.js';
import { AppError } from '../helpers/appError.js';
import { adminIdOf, tokenIdOf } from '../publishing/principals.js';
import * as changeSetItemsRepository from '../repositories/changeSetItems.js';
import * as changeSetsRepository from '../repositories/changeSets.js';
import * as contentRevisionsRepository from '../repositories/contentRevisions.js';
import * as publicationsRepository from '../repositories/publications.js';
import * as sitesRepository from '../repositories/sites.js';
import {
  listChanges,
  type SnapshotDiffQuery,
  type SnapshotEntryChange,
  type SnapshotLocaleChange,
} from '../repositories/snapshotDiff.js';
import { auditChangeSet, getChangeSet, type ChangeSetServiceContext } from './changeSets.js';
import type { ChangeSetView } from './changeSetViews.js';
import { readableModels, sharedEntryDiffArms } from './snapshotChanges.js';

/**
 * Restore to snapshot N (developer-face plan §5, feature 6): a new, reviewable change set that brings live
 * content back to what N served. Nothing is deleted and nothing goes live until the set ships, as a new
 * snapshot. Entries live now but not at N are unpublished; entries changed or unpublished since N publish
 * the revision N served (`publishRevision`, the draft is left alone). Schema is not rolled back. Entries
 * that cannot be restored are listed on the set (the review shows them), never skipped silently. On a
 * workspace that reads shared entries, the home's entries that changed since N are listed too, as not
 * restorable here (`sharedEntry`): they are restored in their home (plan shared-content, D3).
 */
type Reason =
  | 'entry_deleted'
  | 'model_missing'
  | 'publishing_disabled'
  | 'localization_changed'
  | 'locale_missing'
  | 'invalid'
  | 'unique_conflict'
  | 'kind_changed'
  | 'sharedEntry';

export type NotRestorable = {
  entryId: string;
  modelId: string;
  modelKey: string | null;
  locale: string;
  reason: Reason;
  detail: string;
};

type RestoreItem = {
  entryId: string;
  modelId: string;
  locale: string;
  action: 'publish' | 'unpublish';
  sourceRevisionId: string | null;
};

const DIFF_PAGE = 500;

const snapshotNotFound = (seq: number) =>
  new AppError(404, 'SNAPSHOT_NOT_FOUND', `There is no snapshot ${seq}`, { seq });

const tooLarge = (from: number) =>
  new AppError(
    422,
    'CHANGE_SET_TOO_LARGE',
    `Restoring snapshot ${from} would change more than ${RESTORE_MAX_ITEMS} entries; restore a newer snapshot`,
    { limit: RESTORE_MAX_ITEMS },
  );

/** Every page of one diff query, counting (entry, locale) pairs against the restore limit. */
const collectPages = async (
  context: ChangeSetServiceContext,
  query: Omit<SnapshotDiffQuery, 'after' | 'limit'>,
  counted: { total: number },
) => {
  const changes: SnapshotEntryChange[] = [];
  let after: string | undefined;
  do {
    const page = await listChanges({ ...query, after, limit: DIFF_PAGE }, context.db);
    changes.push(...page.items);
    counted.total += page.items.reduce((sum, item) => sum + item.locales.length, 0);
    if (counted.total > RESTORE_MAX_ITEMS) {
      throw tooLarge(query.from);
    }
    after = page.nextAfter ?? undefined;
  } while (after !== undefined);
  return changes;
};

/**
 * Every (entry, locale) whose live content differs between `from` and `to`: the workspace's own, and the
 * shared entries of its homes the caller may read (the changes API's rule: read policy and row filters), so a
 * restore never names a home entry its caller could not see.
 */
const collectChanges = async (context: ChangeSetServiceContext, from: number, to: number) => {
  const counted = { total: 0 };
  const own = await collectPages(context, { siteId: context.site.id, from, to, modelIds: null }, counted);
  const readable = await readableModels(context);
  const homeArms = await sharedEntryDiffArms(
    {
      siteId: context.site.id,
      from,
      to,
      modelIds: readable.map((model) => model.definition.id),
      schema: context.snapshot,
    },
    context.db,
  );
  if (homeArms.length === 0) {
    return own;
  }
  const rowFilter = compileModelRowFilters(
    readable.map((model) => ({ modelId: model.definition.id, rowFilter: model.rowFilter })),
    context.actor,
  );
  const shared = await collectPages(
    context,
    { siteId: context.site.id, from, to, modelIds: [], homeArms, rowFilter },
    counted,
  );
  return [...own, ...shared];
};

type Check = { item?: RestoreItem; blocked?: NotRestorable };

const blockedBy = (
  change: SnapshotEntryChange,
  locale: string,
  model: ContentModel | undefined,
  reason: Reason,
  detail: string,
): Check => ({
  blocked: {
    entryId: change.entryId,
    modelId: change.modelId,
    modelKey: model?.definition.apiKey ?? null,
    locale,
    reason,
    detail,
  },
});

/** Checks that restoring this locale can work against the current schema and content. */
/** What the restore knows about each changed entry: its model now (live entries only) and at the snapshot. */
type EntryKinds = { now: ReadonlyMap<string, string>; then: ReadonlyMap<string, string> };

const checkLocale = async (
  context: ChangeSetServiceContext,
  change: SnapshotEntryChange,
  localeChange: SnapshotLocaleChange,
  kinds: EntryKinds,
): Promise<Check> => {
  const { locale } = localeChange;
  const model = resolveModelById(context.snapshot, change.modelId);
  if (!model) {
    return blockedBy(change, locale, model, 'model_missing', 'The model no longer exists');
  }
  if (!model.definition.draftAndPublish) {
    return blockedBy(
      change,
      locale,
      model,
      'publishing_disabled',
      'The model no longer has drafts and publishing',
    );
  }
  const modelNow = kinds.now.get(change.entryId);
  if (modelNow === undefined) {
    return blockedBy(change, locale, model, 'entry_deleted', 'The entry was deleted since');
  }
  if (localeChange.change === 'published') {
    return {
      item: {
        entryId: change.entryId,
        modelId: change.modelId,
        locale,
        action: 'unpublish',
        sourceRevisionId: null,
      },
    };
  }
  const modelThen = kinds.then.get(change.entryId);
  if (modelThen !== undefined && modelThen !== modelNow) {
    // The revision served then was written under another kind (plan polymorphic-types): its values belong to
    // that kind's fields. Changing the kind back is an explicit editor action, not part of a restore.
    const then = context.snapshot.byId.get(modelThen)?.definition.apiKey;
    return blockedBy(
      change,
      locale,
      model,
      'kind_changed',
      then ? `The entry was a ${then} then; its kind changed since` : 'Its kind changed since',
    );
  }
  if (!context.snapshot.locales.some((candidate) => candidate.code === locale)) {
    return blockedBy(change, locale, model, 'locale_missing', `The locale ${locale} was removed`);
  }
  if (!model.definition.localized && locale !== context.snapshot.defaultLocale) {
    const heads = await changeSetItemsRepository.findHeadsForEntries([change.entryId], context.db);
    if (heads.length > 0 && !heads.some((head) => head.locale === locale)) {
      return blockedBy(
        change,
        locale,
        model,
        'localization_changed',
        'The model stopped being localized since',
      );
    }
  }
  const revision = await contentRevisionsRepository.findById(localeChange.fromRevisionId ?? '', context.db);
  if (!revision) {
    return blockedBy(change, locale, model, 'invalid', 'The revision served then is missing');
  }
  const outcome = validateRevisionData(buildValidator(context.snapshot, model), revision.data);
  if (outcome.issues.length > 0) {
    const first = outcome.issues[0];
    return blockedBy(
      change,
      locale,
      model,
      'invalid',
      `It no longer fits the model: ${first?.path ?? ''} ${first?.message ?? ''}`.trim(),
    );
  }
  const conflicts = await findPublishedUniqueConflicts(context.db, {
    entryId: change.entryId,
    model: model.definition,
    drafts: [{ locale, data: outcome.data }],
  });
  if (conflicts.length > 0) {
    const field = model.definition.fields.find((candidate) => candidate.id === conflicts[0]?.fieldId);
    return blockedBy(
      change,
      locale,
      model,
      'unique_conflict',
      `Another entry now uses its ${field?.apiKey ?? 'unique'} value`,
    );
  }
  return {
    item: {
      entryId: change.entryId,
      modelId: change.modelId,
      locale,
      action: 'publish',
      sourceRevisionId: revision.id,
    },
  };
};

/** A home's entry: restored in its home, never from a workspace that reads it. */
const sharedEntryBlocked = (
  context: ChangeSetServiceContext,
  change: SnapshotEntryChange,
  homeNames: ReadonlyMap<string, string>,
): NotRestorable[] => {
  const model = resolveModelById(context.snapshot, change.modelId);
  const home = homeNames.get(change.siteId);
  return change.locales.map(({ locale }) => ({
    entryId: change.entryId,
    modelId: change.modelId,
    modelKey: model?.definition.apiKey ?? null,
    locale,
    reason: 'sharedEntry' as const,
    detail: home
      ? `A shared entry of the home workspace ${home}; restore it there`
      : 'A shared entry of its home workspace; restore it there',
  }));
};

/** The names of the home workspaces the changes come from (one query). */
const homeNamesOf = async (context: ChangeSetServiceContext, changes: readonly SnapshotEntryChange[]) => {
  const ids = [...new Set(changes.map((change) => change.siteId))].filter((id) => id !== context.site.id);
  const sites = await sitesRepository.findByIds(ids, context.db);
  return new Map(sites.map((site) => [site.id, site.name]));
};

export const restoreSnapshot = async (
  context: ChangeSetServiceContext,
  seq: number,
): Promise<ChangeSetView> => {
  const current = await publicationsRepository.currentSeq(context.site.id, context.db);
  if (seq > current) {
    throw snapshotNotFound(seq);
  }
  if (seq === current) {
    throw new AppError(
      409,
      'SNAPSHOT_IS_CURRENT',
      `Snapshot ${seq} is the live snapshot; there is nothing to restore`,
    );
  }
  const all = await collectChanges(context, seq, current);
  const changes = all.filter((change) => change.siteId === context.site.id);
  const shared = all.filter((change) => change.siteId !== context.site.id);
  const homeNames = await homeNamesOf(context, shared);
  const entryIds = changes.map((change) => change.entryId);
  const kinds: EntryKinds = {
    now: new Map(
      (await changeSetItemsRepository.findLiveEntryModels(entryIds, context.db)).map((row) => [
        row.id,
        row.model_id,
      ]),
    ),
    then: new Map(
      (await publicationsRepository.findModelsLiveAt(context.site.id, entryIds, seq, context.db)).map(
        (row) => [row.entry_id, row.model_id],
      ),
    ),
  };
  const items: RestoreItem[] = [];
  const blocked: NotRestorable[] = shared.flatMap((change) => sharedEntryBlocked(context, change, homeNames));
  for (const change of changes) {
    for (const localeChange of change.locales) {
      const check = await checkLocale(context, change, localeChange, kinds);
      if (check.item) {
        items.push(check.item);
      }
      if (check.blocked) {
        blocked.push(check.blocked);
      }
    }
  }
  const id = await context.db.transaction().execute(async (trx) => {
    const row = await changeSetsRepository.insert(
      {
        site_id: context.site.id,
        title: `Restore snapshot ${seq}`,
        description: `Brings live content back to what snapshot ${seq} served. The schema is not rolled back.`,
        source: 'restore',
        restore_of_seq: String(seq),
        restore_report: JSON.stringify(blocked),
        created_by: adminIdOf(context.actor),
        created_by_token: tokenIdOf(context.actor),
      },
      trx,
    );
    await changeSetItemsRepository.insertEntryItems(row.id, items, trx);
    await auditChangeSet(trx, context, row.id, 'change_set.create', {
      title: row.title,
      restoreOf: seq,
      items: items.length,
      notRestorable: blocked.length,
    });
    return row.id;
  });
  return getChangeSet(context, id);
};
