import { isSeoField, type SeoDefaults } from '@shapio/schema';
import type { RawBuilder } from 'kysely';
import {
  compileHeadPage,
  type HeadQueryPlan,
  type HeadRow,
  type HeadSource,
  type MemberReads,
} from '../content/compiler/compile.js';
import { entryIdIs } from '../content/compiler/conditions.js';
import { toLimitOffset } from '../content/compiler/paginate.js';
import { selectFields } from '../content/compiler/select.js';
import { compileOrderBy } from '../content/compiler/sort.js';
import type { ContentQuery, RichTextMode } from '../content/compiler/types.js';
import { groupByMember, type ReadMember } from '../content/family.js';
import { liveHomes } from '../content/homes.js';
import { readScopeFor } from '../content/locales.js';
import type { ContentModel } from '../content/model.js';
import {
  homesOf,
  needsFollowUpReads,
  needsMediaReads,
  projectMemberRows,
  systemAttributes,
  type ReadEnvironment,
  type ReadLens,
} from '../content/read.js';
import { visibleReferenceFilter } from '../content/visibleReferences.js';
import type { Policy } from '../permissions/types.js';
import * as contentQueriesRepository from '../repositories/contentQueries.js';
import * as publicationsRepository from '../repositories/publications.js';
import { activeLens, type ContentServiceContext } from './contentAccess.js';
import {
  interfaceArms,
  interfaceOrderBy,
  type InterfaceRoute,
  type QueryMember,
} from './contentInterfaceReads.js';
import { familyQueryPlan, sortOf } from './contentReads.js';
import { homesFor } from './sharedEntryHomes.js';
import { loadSeoDefaults } from './siteSeo.js';

/**
 * Delivery-shaped reads (delivery, preview, GraphQL root fields) at one consistent moment (plan
 * delivery-perf). The heads, the page total and the site's publication sequence come from one statement, so
 * a read that needs nothing else (no relation, populate or asset follow-up) runs without a transaction.
 * Anything that needs a follow-up statement runs in one REPEATABLE READ, read-only transaction, so every
 * statement of the response sees the moment `meta.snapshot` names, except a live published read whose only
 * follow-up is relation visibility: that runs on the pool (`readConsistently` explains why it is safe).
 */

/**
 * A delivery read's environment. `homes`: where homed types are read from (`homesFor`); absent, a live read
 * resolves them from the view, and a pinned read reads every model from its own workspace's log (shared entries
 * then read as missing: pass the pinned homes).
 */
export const deliveryEnvironment = (
  context: ContentServiceContext,
  executor: ReadEnvironment['executor'],
  source: HeadSource,
  locale: string | undefined,
  richText?: RichTextMode,
  seo?: SeoDefaults,
  homes?: MemberReads,
): ReadEnvironment => ({
  executor,
  snapshot: context.snapshot,
  permissions: context.permissions,
  actor: context.actor,
  siteId: context.site.id,
  ...homesOf({
    homes: homes ?? (source.kind === 'heads' ? liveHomes(context.snapshot, context.site.id) : undefined),
  }),
  audience: 'delivery',
  source,
  locale,
  ...(context.media ? { media: context.media } : {}),
  ...(richText ? { richText } : {}),
  ...(seo ? { seo } : {}),
  ...readLensOf(context),
});

/** The projection's lens (plan schema-lenses): none for today's version or an identity lens. */
const readLensOf = (context: ContentServiceContext): { lens?: ReadLens } => {
  const lens = activeLens(context);
  return lens
    ? {
        lens: {
          view: lens.view,
          lensFor: lens.lensFor,
          selection: context.lensSelection ? new Set(context.lensSelection) : null,
        },
      }
    : {};
};

/**
 * A delivery-shaped read of one model, once the caller is authorized and the query parsed. `source` is
 * published heads, a snapshot, or drafts (previews); `conditions` adds row restrictions on top of the query's
 * own (a preview token's entry scope).
 */
export type DeliveryRead = {
  context: ContentServiceContext;
  source: HeadSource;
  model: ContentModel;
  policy: Policy;
  query: ContentQuery;
  fallback: boolean;
  conditions?: readonly RawBuilder<unknown>[];
  /** `?seo=resolved`: the site's SEO defaults (loaded by `withSeoDefaults`). */
  seo?: SeoDefaults;
  /**
   * A family read (plan polymorphic-types): every kind of the model the caller may read, the model included,
   * each with its own policy. Absent: the model alone, under `policy`.
   */
  members?: readonly ReadMember[];
  /**
   * An interface read (plan interfaces): the interface, and the members the read covers, each with the query
   * on its own fields (`queryMembers`). `model` and `policy` are then the first member's, and unused.
   */
  contract?: { route: InterfaceRoute; members: readonly QueryMember[] };
  /** Homed types read from another workspace (loaded by `withHomes`, plan shared-content D2). */
  homes?: MemberReads;
};

/** The kinds a read covers: its members, or the model alone. */
const membersOf = (read: DeliveryRead): readonly ReadMember[] =>
  read.contract?.members ?? read.members ?? [{ model: read.model, policy: read.policy }];

/** The query a member is read with: its own on an interface read, the read's otherwise. */
const queryOf = (read: DeliveryRead, member: ReadMember): ContentQuery =>
  read.contract?.members.find((candidate) => candidate.model === member.model)?.query ?? read.query;

/** Whether any member's query populates. */
const populates = (read: DeliveryRead): boolean =>
  membersOf(read).some((member) => queryOf(read, member).populate.size > 0);

/** What a read saw: its environment (for projection), the rows, the page total and the publication sequence. */
type ConsistentHeads = {
  env: ReadEnvironment;
  rows: HeadRow[];
  /** Null unless the read asked for it. */
  total: number | null;
  seq: number;
};

const environmentOf = (read: DeliveryRead, executor: ReadEnvironment['executor']) =>
  deliveryEnvironment(
    read.context,
    executor,
    read.source,
    read.query.locale,
    read.query.richText,
    read.seo,
    read.homes,
  );

/**
 * Selected top-level relation or media fields, populate, or a default SEO image to show: the read will need a
 * follow-up statement.
 */
const followsUp = (read: DeliveryRead): boolean =>
  populates(read) ||
  membersOf(read).some((member) =>
    selectFields(member.model, member.policy.readMask, queryOf(read, member).fields).some(
      (field) =>
        field.type === 'relation' ||
        field.type === 'media' ||
        (Boolean(read.seo?.imageId) && isSeoField(field)),
    ),
  );

/** `needsFollowUpReads` over every kind among the rows. */
const rowsNeedFollowUp = (env: ReadEnvironment, read: DeliveryRead, rows: readonly HeadRow[]): boolean =>
  groupByMember(membersOf(read), rows).some(({ member, rows: memberRows }) =>
    needsFollowUpReads(env, member.model, memberRows, queryOf(read, member), member.policy),
  );

/** `needsMediaReads` over every kind among the rows. */
const rowsNeedMedia = (env: ReadEnvironment, read: DeliveryRead, rows: readonly HeadRow[]): boolean =>
  groupByMember(membersOf(read), rows).some(({ member, rows: memberRows }) =>
    needsMediaReads(
      env,
      member.model,
      memberRows,
      selectFields(member.model, member.policy.readMask, queryOf(read, member).fields),
    ),
  );

/**
 * A live read of published heads (no `?snapshot`, not a preview or draft read, no extra conditions) without
 * populate: its only possible follow-up is relation visibility (asset views are checked on the rows).
 */
const isLiveVisibilityRead = (read: DeliveryRead): boolean =>
  read.source.kind === 'heads' &&
  read.source.state === 'published' &&
  !populates(read) &&
  (read.conditions?.length ?? 0) === 0;

/**
 * Loads the site's SEO defaults when the query asks for resolved SEO. Read before the heads, outside their
 * consistent moment: defaults are not part of a snapshot (`?snapshot=N&seo=resolved` uses today's).
 */
const withSeoDefaults = async (read: DeliveryRead): Promise<DeliveryRead> =>
  read.query.seo === 'resolved'
    ? { ...read, seo: await loadSeoDefaults(read.context.site.id, read.context.db) }
    : read;

/**
 * Resolves where homed types are read from, once per read (plan shared-content, D3): no query for a live read,
 * one small one for a pinned read.
 */
const withHomes = async (read: DeliveryRead): Promise<DeliveryRead> => ({
  ...read,
  homes: await homesFor(
    { db: read.context.db, snapshot: read.context.snapshot, siteId: read.context.site.id },
    read.source,
  ),
});

/** Everything a read loads before its heads: SEO defaults and homes. */
const prepared = async (read: DeliveryRead): Promise<DeliveryRead> => withHomes(await withSeoDefaults(read));

const seqOf = (seq: number | null): number => {
  if (seq === null) {
    throw new Error('The workspace has no publication state');
  }
  return seq;
};

/**
 * Runs the plan's statement on the pool when the read cannot need a follow-up, and keeps that result when
 * the rows indeed need none; otherwise reads again inside one REPEATABLE READ transaction. `finish` projects
 * the rows (through the same executor), so its own statements see the same moment. A live published read
 * whose only follow-up is relation visibility also stays on the pool (see below).
 */
const readConsistently = async <T>(
  read: DeliveryRead,
  plan: HeadQueryPlan,
  options: { total: boolean },
  finish: (heads: ConsistentHeads) => Promise<T>,
): Promise<T> => {
  const compiled = compileHeadPage(plan, options);
  const { db } = read.context;
  const live = isLiveVisibilityRead(read);
  if (!followsUp(read) || live) {
    const env = environmentOf(read, db);
    const { rows, meta } = await contentQueriesRepository.runHeadPage(compiled.rows, db);
    // An empty page carries no meta row; the transaction below reads it consistently.
    if (meta && !rowsNeedFollowUp(env, read, rows)) {
      return finish({ env, rows, total: meta.total, seq: seqOf(meta.seq) });
    }
    // Relation visibility on the pool, without BEGIN … REPEATABLE READ … COMMIT (plan delivery-perf-2, step
    // 4). The heads and `meta.snapshot` come from the one statement above; the visibility fetch is a second
    // statement that may see a later moment. That can only move a target to its newer live state: the fetch
    // itself reads published heads only (and the target's read policy), so a target unpublished or deleted in
    // between is hidden, and one published in between is shown although the snapshot named predates it. It
    // never shows an unpublished target (rule 7). Pinned (`?snapshot=N`), preview and draft reads, populate and
    // asset views keep the transaction, so their responses are exactly the moment they name.
    if (meta && live && !rowsNeedMedia(env, read, rows)) {
      return finish({ env, rows, total: meta.total, seq: seqOf(meta.seq) });
    }
  }
  return contentQueriesRepository.withConsistentRead(async (trx) => {
    const env = environmentOf(read, trx);
    const page = await contentQueriesRepository.runHeadPage(compiled.rows, trx);
    const meta = page.meta ?? (await contentQueriesRepository.runHeadPageMeta(compiled.meta, trx));
    return finish({ env, rows: page.rows, total: meta.total, seq: seqOf(meta.seq) });
  }, db);
};

const localesOf = (read: DeliveryRead) =>
  readScopeFor(read.context.snapshot, read.model.definition, read.query.locale, { fallback: read.fallback });

const toEntries = async (read: DeliveryRead, env: ReadEnvironment, rows: readonly HeadRow[]) =>
  (await projectMemberRows(env, membersOf(read), rows, (member) => queryOf(read, member))).map(
    ({ row, data }) => ({
      ...systemAttributes(env, row),
      ...data,
    }),
  );

export type EntryPage = {
  entries: Array<Record<string, unknown>>;
  limit: number;
  /** The matching total (0 when not asked for). */
  total: number;
  /** The site's publication sequence when the page was read. */
  seq: number;
};

/**
 * One page of entries in the delivery shape, with the total (`total: false` skips counting: a singleton) and
 * the publication sequence it was read at. `check` runs on the sequence before anything is projected.
 */
export const readEntryPage = async (
  unloaded: DeliveryRead,
  options: { total: boolean; check?: (seq: number) => void } = { total: true },
): Promise<EntryPage> => {
  const read = await prepared(unloaded);
  const { context, model } = read;
  if (read.contract) {
    return readInterfacePage(read, read.contract, options);
  }
  const query = {
    ...read.query,
    filter: await visibleReferenceFilter(
      environmentOf(read, context.db),
      model.definition.id,
      read.query.filter,
    ),
  };
  const { limit, offset } = toLimitOffset(query.page, query.pageSize);
  const members = membersOf(read);
  const family = familyQueryPlan(context, query, members, read.homes);
  const plan: HeadQueryPlan = {
    siteId: context.site.id,
    ...homesOf(read),
    members: family.members,
    source: read.source,
    locales: localesOf(read),
    conditions: [...family.conditions, ...(read.conditions ?? [])],
    // A caller's extra conditions (a preview token's entry scope) are not inspected: they keep the join.
    conditionsReadEntries: Boolean(family.conditionsReadEntries) || (read.conditions?.length ?? 0) > 0,
    orderBy: compileOrderBy(sortOf(query, model, members)),
    limit,
    offset,
  };
  return readConsistently(read, plan, { total: options.total }, async ({ env, rows, total, seq }) => {
    options.check?.(seq);
    return { entries: await toEntries(read, env, rows), limit, total: total ?? 0, seq };
  });
};

/** One entry by ID in the delivery shape (undefined when it is not there for this read), and the sequence. */
export const readOneEntry = async (
  unloaded: DeliveryRead,
  id: string,
  options: { check?: (seq: number) => void } = {},
): Promise<{ entry: Record<string, unknown> | undefined; seq: number }> => {
  const read = await prepared(unloaded);
  const { context } = read;
  if (read.contract) {
    return readInterfaceEntry(read, read.contract, id, options);
  }
  // An entry by ID: no filter, search or kind narrowing applies.
  const { kinds: _kinds, ...query } = read.query;
  const family = familyQueryPlan(
    context,
    { ...query, filter: null, search: null },
    membersOf(read),
    read.homes,
  );
  const plan: HeadQueryPlan = {
    siteId: context.site.id,
    ...homesOf(read),
    members: family.members,
    source: read.source,
    locales: localesOf(read),
    conditions: [...family.conditions, ...(read.conditions ?? []), entryIdIs(id)],
    orderBy: [],
    limit: 1,
  };
  return readConsistently(read, plan, { total: false }, async ({ env, rows, seq }) => {
    options.check?.(seq);
    const [entry] = await toEntries(read, env, rows);
    return { entry, seq };
  });
};

/** The plan of an interface read: one arm per member, each with its own conditions, sort and locales. */
const interfacePlan = async (
  read: DeliveryRead,
  contract: NonNullable<DeliveryRead['contract']>,
  members: readonly QueryMember[],
  filtered: boolean,
): Promise<Omit<HeadQueryPlan, 'limit' | 'offset'>> => {
  const env = environmentOf(read, read.context.db);
  return {
    siteId: read.context.site.id,
    ...homesOf(read),
    members: await interfaceArms(env, contract.route, members, { fallback: read.fallback, filtered }),
    source: read.source,
    locales: { kind: 'any' },
    conditions: [...(read.conditions ?? [])],
    conditionsReadEntries: (read.conditions?.length ?? 0) > 0,
    orderBy: filtered ? interfaceOrderBy(members) : [],
  };
};

/** A page of an interface read (plan interfaces, D6). */
const readInterfacePage = async (
  read: DeliveryRead,
  contract: NonNullable<DeliveryRead['contract']>,
  options: { total: boolean; check?: (seq: number) => void },
): Promise<EntryPage> => {
  const { limit, offset } = toLimitOffset(read.query.page, read.query.pageSize);
  if (contract.route.members.length === 0) {
    // No type implements the interface yet: an empty page at the site's current sequence.
    const seq = await publicationsRepository.currentSeq(read.context.site.id, read.context.db);
    options.check?.(seq);
    return { entries: [], limit, total: 0, seq };
  }
  const plan: HeadQueryPlan = {
    ...(await interfacePlan(read, contract, contract.members, true)),
    limit,
    offset,
  };
  return readConsistently(read, plan, { total: options.total }, async ({ env, rows, total, seq }) => {
    options.check?.(seq);
    return { entries: await toEntries(read, env, rows), limit, total: total ?? 0, seq };
  });
};

/** One entry of an interface read by ID: every readable member, no filter, search or kind narrowing. */
const readInterfaceEntry = async (
  read: DeliveryRead,
  contract: NonNullable<DeliveryRead['contract']>,
  id: string,
  options: { check?: (seq: number) => void },
): Promise<{ entry: Record<string, unknown> | undefined; seq: number }> => {
  if (contract.route.members.length === 0) {
    const seq = await publicationsRepository.currentSeq(read.context.site.id, read.context.db);
    options.check?.(seq);
    return { entry: undefined, seq };
  }
  const base = await interfacePlan(read, contract, contract.members, false);
  const plan: HeadQueryPlan = { ...base, conditions: [...base.conditions, entryIdIs(id)], limit: 1 };
  return readConsistently(read, plan, { total: false }, async ({ env, rows, seq }) => {
    options.check?.(seq);
    const [entry] = await toEntries(read, env, rows);
    return { entry, seq };
  });
};
