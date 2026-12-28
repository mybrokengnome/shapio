import { effectiveTitleField, isModelDefinition, type FieldDefinition } from '@shapio/schema';
import type { Kysely, Transaction } from 'kysely';
import {
  compileModelRowFilters,
  compileRowFilter,
  maskAllows,
  rowReadMask,
} from '../content/compiler/policy.js';
import type { OtherWorkspaceReferrers } from '../content/errors.js';
import type { DB } from '../db/types.js';
import type { Policy } from '../permissions/types.js';
import * as entriesRepository from '../repositories/entries.js';
import * as entryHeadsRepository from '../repositories/entryHeads.js';
import * as relationEdgesRepository from '../repositories/relationEdges.js';
import { titleOf } from './changeSetViews.js';
import { assertEntryVisible, entryModelWithPolicy, type ContentServiceContext } from './contentAccess.js';
import { statusOf, type EntryStatus } from './contentReads.js';
import { seesEverySite } from './networkScope.js';

type Executor = Kysely<DB> | Transaction<DB>;

/**
 * A live entry of the entry's own workspace that links to it, once per entry: the locale its link is shown
 * in (the asked locale, else the default, else another it links from), whether that locale's draft links
 * (`draft`) or only its published head (`published`), its title there (null when the caller may not read
 * the title field on it), and its status there.
 */
type ReferrerView = {
  entryId: string;
  modelId: string;
  locale: string;
  state: string;
  title: string | null;
  status: EntryStatus;
};

type ModelCount = { modelId: string; entries: number };

/**
 * Who links to an entry. Same-workspace referrers are listed (newest first, up to `REFERRERS_PER_TYPE` per
 * model) and counted per model (`byModel`, every one), only among those the caller may read; `hidden` counts
 * the rest. Those in other workspaces (links to a shared entry) are counted only, never by entry, model, or
 * workspace, except per workspace (key, name, count) for a caller who sees every workspace.
 */
type ReferrersView = {
  referrers: ReferrerView[];
  byModel: ModelCount[];
  hidden: number;
  otherWorkspaces: OtherWorkspaceReferrers;
};

/** Linking entries listed per content type; `byModel` counts the rest. */
const REFERRERS_PER_TYPE = 10;

const sum = (counts: ReadonlyArray<{ entries: number }>) =>
  counts.reduce((total, row) => total + row.entries, 0);

/** A model the caller may read: its read policy and its title field (effective: a kind's may be inherited). */
type Readable = { policy: Policy; titleField: FieldDefinition | undefined };

/** The models the caller may read, among those given and known to the request's view. */
const readableModels = async (
  context: ContentServiceContext,
  modelIds: readonly string[],
  executor: Executor,
) => {
  const readable = new Map<string, Readable>();
  for (const modelId of modelIds) {
    const definition = context.snapshot.resolve(modelId);
    if (!definition || !isModelDefinition(definition)) {
      continue;
    }
    const policy = await context.permissions.evaluate(context.actor, { action: 'read', modelId }, executor);
    if (policy.allowed) {
      readable.set(modelId, { policy, titleField: effectiveTitleField(definition) });
    }
  }
  return readable;
};

/** Per model, the distinct entries that link here and pass the model's read row filter. */
const readableCounts = async (
  context: ContentServiceContext,
  id: string,
  all: readonly ModelCount[],
  readable: ReadonlyMap<string, Readable>,
  executor: Executor,
): Promise<ModelCount[]> => {
  const linking = all.filter((row) => readable.has(row.modelId));
  const rowFilter = compileModelRowFilters(
    linking.map(({ modelId }) => ({ modelId, rowFilter: readable.get(modelId)?.policy.rowFilter ?? null })),
    context.actor,
  );
  const counts = rowFilter
    ? await relationEdgesRepository.countReferrersByModel(
        {
          targetEntryId: id,
          siteId: context.site.id,
          modelIds: linking.map((row) => row.modelId),
          rowFilter,
        },
        executor,
      )
    : linking;
  return counts
    .filter((row) => row.entries > 0)
    .sort((a, b) => b.entries - a.entries || a.modelId.localeCompare(b.modelId));
};

/** The locale a referrer is shown in: the asked one, else the default, else the first it links from. */
const shownLocale = (locales: readonly string[], asked: string | undefined, defaultLocale: string) =>
  (asked && locales.includes(asked) ? asked : undefined) ??
  (locales.includes(defaultLocale) ? defaultLocale : [...locales].sort()[0]);

/** The newest readable referrers of each model, titled and with their status: one query per model, then two. */
const listReferrers = async (
  context: ContentServiceContext,
  id: string,
  counts: readonly ModelCount[],
  readable: ReadonlyMap<string, Readable>,
  locale: string | undefined,
  executor: Executor,
): Promise<ReferrerView[]> => {
  const rows: Awaited<ReturnType<typeof relationEdgesRepository.findReferrerEntries>> = [];
  // One after the other: in a write transaction every read goes through its one connection.
  for (const { modelId } of counts) {
    const rowFilter = compileRowFilter(readable.get(modelId)?.policy.rowFilter ?? null, context.actor);
    rows.push(
      ...(await relationEdgesRepository.findReferrerEntries(
        { targetEntryId: id, siteId: context.site.id, modelIds: [modelId], rowFilter },
        REFERRERS_PER_TYPE,
        executor,
      )),
    );
  }
  const entryIds = rows.map((row) => row.id);
  const links = await relationEdgesRepository.findLinksFrom(id, entryIds, executor);
  const heads = await entryHeadsRepository.findForEntriesOnSite(
    context.site.id,
    counts.map((row) => row.modelId),
    entryIds,
    executor,
  );
  return rows.flatMap((row) => {
    const own = links.filter((link) => link.source_entry_id === row.id);
    const shown = shownLocale(
      [...new Set(own.map((link) => link.locale))],
      locale,
      context.snapshot.defaultLocale,
    );
    const model = readable.get(row.model_id);
    if (shown === undefined || !model) {
      return [];
    }
    const ownHeads = heads.filter((head) => head.entry_id === row.id);
    const draft = ownHeads.find((head) => head.locale === shown && head.state === 'draft');
    const published = ownHeads.find((head) => head.locale === shown && head.state === 'published');
    const { policy, titleField } = model;
    const titleShown =
      titleField !== undefined && maskAllows(rowReadMask(policy, context.actor, row), titleField);
    return [
      {
        entryId: row.id,
        modelId: row.model_id,
        locale: shown,
        state: own.some((link) => link.locale === shown && link.state === 'draft') ? 'draft' : 'published',
        title: titleShown ? titleOf(context.snapshot, row.model_id, ownHeads, shown) : null,
        status: draft ? statusOf(draft, published) : 'published',
      },
    ];
  });
};

/**
 * Who links to an entry, as the caller may see it (`ReferrersView`). Every read goes through `executor`, so
 * delete protection reads inside its write transaction.
 */
export const referrersOf = async (
  context: ContentServiceContext,
  id: string,
  locale: string | undefined,
  executor: Executor = context.db,
): Promise<ReferrersView> => {
  const all = await relationEdgesRepository.countReferrersByModel(
    { targetEntryId: id, siteId: context.site.id },
    executor,
  );
  const readable = await readableModels(
    context,
    all.map((row) => row.modelId),
    executor,
  );
  const byModel = all.length === 0 ? [] : await readableCounts(context, id, all, readable, executor);
  const referrers =
    byModel.length === 0 ? [] : await listReferrers(context, id, byModel, readable, locale, executor);
  const elsewhere = await relationEdgesRepository.countReferrersElsewhere(id, context.site.id, executor);
  const workspaces = elsewhere.map(({ key, name, entries: count }) => ({
    workspace: { key, name },
    entries: count,
  }));
  return {
    referrers,
    byModel,
    hidden: sum(all) - sum(byModel),
    otherWorkspaces: {
      entries: sum(elsewhere),
      ...(seesEverySite(context.actor) ? { workspaces } : {}),
    },
  };
};

/**
 * `GET /api/admin/content/:modelKey/:id/referrers`: who links to an entry ("Linked from" on the entry screen,
 * and the unpublish and delete confirmations). Under the entry's own read permission; an entry of another
 * workspace (a shared entry read from elsewhere included) is not found. Referrers the caller may not read are
 * neither listed nor counted.
 */
export const getReferrers = async (
  context: ContentServiceContext,
  modelKey: string,
  id: string,
  locale: string | undefined,
): Promise<Omit<ReferrersView, 'hidden'>> => {
  const { model, policy } = await entryModelWithPolicy(context, modelKey, id, 'read');
  assertEntryVisible(
    policy,
    context.actor,
    await entriesRepository.findLive(id, model.definition.id, context.site.id, context.db),
    id,
  );
  // Not `hidden`: only a refused delete says how many linking entries the caller may not see.
  const { referrers, byModel, otherWorkspaces } = await referrersOf(context, id, locale);
  return { referrers, byModel, otherWorkspaces };
};
