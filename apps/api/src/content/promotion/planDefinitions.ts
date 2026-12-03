import {
  decideSync,
  hashDefinition,
  parseDefinition,
  type LensEffect,
  type SchemaDefinition,
  type SyncConflictReason,
  type SyncDecision,
  type SyncSkipReason,
  type ValidationIssue,
} from '@shapio/schema';
import { safeEqual } from '../../helpers/tokens.js';
import type { SchemaDraftRow } from '../../repositories/schemaDrafts.js';
import * as schemaDraftsRepository from '../../repositories/schemaDrafts.js';
import { buildSnapshot, type ActiveDefinition, type SchemaSnapshot } from '../../schema/snapshot.js';
import { planDrafts } from '../../services/changeSetPlanning.js';
import { olderClientsEffectsOf } from '../../services/changeSetReviewOlderClients.js';
import type { ChangeSetServiceContext } from '../../services/changeSets.js';
import { isDefinitionOverwrite, type PromotionDefinitionRecord, type PromotionOverwrite } from './format.js';
import { promotionPin } from './hash.js';

/**
 * The definitions part of a pull's plan (plan promotion §7): each bundle definition decided against this
 * instance with `decideSync` and a hash-only base (versions are per instance), then the ones to write planned
 * together with the change set planner, as the drafts the arrived set will hold. A definition of another
 * workspace, or of the other scope (shared here, the workspace's own upstream, or the reverse), is a conflict.
 * A dependency (a definition the set's entries need that the set did not change) is not decided three-way:
 * see `decideDependency`.
 */
export type DefinitionConflictReason =
  | SyncConflictReason
  | 'otherWorkspace'
  | 'otherScope'
  | 'invalid'
  | 'definitionDiffers'
  /** An overwrite choice whose pin is out of date (changed here since the dry run, or the signing secret did): run it again. */
  | 'staleOverwrite';

export type DefinitionPlanItem = {
  id: string;
  kind: PromotionDefinitionRecord['kind'];
  scope: PromotionDefinitionRecord['scope'];
  apiKey: string | null;
  action: 'create' | 'update' | 'delete' | 'skip' | 'conflict';
  reason: SyncSkipReason | DefinitionConflictReason | null;
  /** The version here the draft is based on (null: the definition is new here). */
  baseVersion: number | null;
  breaking: boolean;
  destructive: boolean;
  changes: Array<{ kind: string; fieldId: string | null; breaking: boolean; destructive: boolean }>;
  /** What each change means for a client still on the version before it (as the set's review shows). */
  olderClientsEffects: LensEffect[];
  issues: ValidationIssue[];
  /** The definition here now, and the one the set ships: the definition diff. */
  before: SchemaDefinition | null;
  after: SchemaDefinition | null;
  /** Not changed by the set: the set's entries need it (created here when missing). */
  dependency: boolean;
  /**
   * The opaque pin of the definition here now (`promotionPin`): what a "use the upstream's version" choice
   * sends back. Never the definition hash.
   */
  targetPin: string;
  /** The puller chose the upstream's version of this definition over the different one here. */
  overwrite: boolean;
};

/** One draft the arrived set gets. */
export type DraftWrite = {
  definitionId: string;
  kind: string;
  apiKey: string;
  baseVersion: number | null;
  definition: SchemaDefinition | null;
  shared: boolean;
};

export type DefinitionsPlan = {
  items: DefinitionPlanItem[];
  drafts: DraftWrite[];
  /** The view with the drafts applied: what entries are checked against. */
  proposed: SchemaSnapshot;
  /** Other open sets with drafts of the same definitions. */
  otherSets: Array<{ id: string; title: string; definitionId: string }>;
  /** Definitions the drafts change (a plan with changes): what older clients are checked against. */
  changedIds: string[];
};

const NO_DIFF: Pick<
  DefinitionPlanItem,
  'breaking' | 'destructive' | 'changes' | 'olderClientsEffects' | 'issues'
> = {
  breaking: false,
  destructive: false,
  changes: [],
  olderClientsEffects: [],
  issues: [],
};

/** What pins a definition's state here: the pin key and the workspace planned for. */
export type DefinitionPinning = { pinKey: Buffer; siteId: string };

const pinOf = (pinning: DefinitionPinning, id: string, active: ActiveDefinition | undefined) =>
  promotionPin(pinning.pinKey, { siteId: pinning.siteId, kind: 'definition', id }, active?.hash ?? null);

const baseItem = (
  record: PromotionDefinitionRecord,
  active: ActiveDefinition | undefined,
  pinning: DefinitionPinning,
) => ({
  id: record.id,
  kind: record.kind,
  scope: record.scope,
  apiKey: (record.definition?.apiKey as string | undefined) ?? active?.definition.apiKey ?? null,
  baseVersion: active?.version ?? null,
  before: active?.definition ?? null,
  dependency: record.dependency === true,
  targetPin: pinOf(pinning, record.id, active),
  overwrite: false,
});

const conflict = (
  record: PromotionDefinitionRecord,
  active: ActiveDefinition | undefined,
  pinning: DefinitionPinning,
  reason: DefinitionConflictReason,
  after: SchemaDefinition | null,
  issues: ValidationIssue[] = [],
): DefinitionPlanItem => ({
  ...baseItem(record, active, pinning),
  ...NO_DIFF,
  issues,
  action: 'conflict',
  reason,
  after,
});

/** The scope check: another workspace's definition, or one shared here that is the workspace's own upstream. */
const scopeConflict = (
  context: ChangeSetServiceContext,
  record: PromotionDefinitionRecord,
  active: ActiveDefinition | undefined,
): DefinitionConflictReason | undefined => {
  if (!active) {
    return undefined;
  }
  if (active.siteId !== null && active.siteId !== context.site.id) {
    return 'otherWorkspace';
  }
  return (active.siteId === null) === (record.scope === 'network') ? undefined : 'otherScope';
};

const decide = async (
  record: PromotionDefinitionRecord,
  active: ActiveDefinition | undefined,
  after: SchemaDefinition | null,
): Promise<SyncDecision> =>
  decideSync({
    ...(after ? { local: { definition: after, hash: await hashDefinition(after) } } : {}),
    ...(record.beforeHash ? { base: { hash: record.beforeHash } } : {}),
    ...(active
      ? { remote: { definition: active.definition, version: active.version, hash: active.hash } }
      : {}),
    prune: true,
  });

type Decided = { item: DefinitionPlanItem | null; draft?: DraftWrite };

const draftOf = (
  record: PromotionDefinitionRecord,
  active: ActiveDefinition | undefined,
  after: SchemaDefinition | null,
): DraftWrite => ({
  definitionId: record.id,
  kind: after?.kind ?? record.kind,
  apiKey: after?.apiKey ?? active?.definition.apiKey ?? record.id,
  baseVersion: active?.version ?? null,
  definition: after,
  shared: record.scope === 'network',
});

/** The record's definition parsed against the one here, or the `invalid` conflict. */
const parseRecord = (
  record: PromotionDefinitionRecord,
  active: ActiveDefinition | undefined,
  pinning: DefinitionPinning,
): { after: SchemaDefinition | null } | { item: DefinitionPlanItem } => {
  if (record.definition === null) {
    return { after: null };
  }
  const parsed = parseDefinition(record.definition, active ? { previous: active.definition } : {});
  if (!parsed.ok || parsed.definition.id !== record.id || parsed.definition.kind !== record.kind) {
    const issues = parsed.ok
      ? [{ path: '/id', code: 'INVALID_ID' as const, message: 'does not match the bundle record' }]
      : parsed.issues;
    return { item: conflict(record, active, pinning, 'invalid', null, issues) };
  }
  return { after: parsed.definition };
};

/**
 * A definition the set's entries need (not changed by the set): the same here (by hash) is nothing to do and
 * not listed; missing here is created by the arrived set; different here is `definitionDiffers`, unless the
 * puller chose the upstream's version for exactly the version seen now, which the arrived set then updates.
 */
export const decideDependency = async (
  record: PromotionDefinitionRecord,
  active: ActiveDefinition | undefined,
  after: SchemaDefinition,
  overwrite: readonly PromotionOverwrite[],
  pinning: DefinitionPinning,
): Promise<Decided> => {
  if (!active) {
    return {
      item: { ...baseItem(record, active, pinning), ...NO_DIFF, action: 'create', reason: null, after },
      draft: draftOf(record, active, after),
    };
  }
  if ((await hashDefinition(after)) === active.hash) {
    return { item: null };
  }
  const choices = overwrite.filter(
    (candidate) => isDefinitionOverwrite(candidate) && candidate.definitionId === record.id,
  );
  const chosen = choices.some(
    (candidate) =>
      isDefinitionOverwrite(candidate) && safeEqual(candidate.targetPin, pinOf(pinning, record.id, active)),
  );
  if (!chosen) {
    const reason = choices.length > 0 ? 'staleOverwrite' : 'definitionDiffers';
    return { item: conflict(record, active, pinning, reason, after) };
  }
  return {
    item: {
      ...baseItem(record, active, pinning),
      ...NO_DIFF,
      action: 'update',
      reason: null,
      after,
      overwrite: true,
    },
    draft: draftOf(record, active, after),
  };
};

/** One record decided (no planning yet): a conflict, a skip, nothing (a dependency already here), or a draft. */
const decideRecord = async (
  context: ChangeSetServiceContext,
  record: PromotionDefinitionRecord,
  overwrite: readonly PromotionOverwrite[],
  pinning: DefinitionPinning,
): Promise<Decided> => {
  const active = context.snapshot.network.byId.get(record.id);
  const scope = scopeConflict(context, record, active);
  if (scope) {
    return { item: conflict(record, active, pinning, scope, null) };
  }
  const parsed = parseRecord(record, active, pinning);
  if ('item' in parsed) {
    return parsed;
  }
  const { after } = parsed;
  if (record.dependency && after) {
    return decideDependency(record, active, after, overwrite, pinning);
  }
  const decision = await decide(record, active, after);
  if (decision.action === 'conflict' || decision.action === 'skip') {
    return {
      item: {
        ...baseItem(record, active, pinning),
        ...NO_DIFF,
        action: decision.action,
        reason: decision.reason,
        after,
      },
    };
  }
  return {
    item: { ...baseItem(record, active, pinning), ...NO_DIFF, action: decision.action, reason: null, after },
    draft: draftOf(record, active, after),
  };
};

/** Draft rows as the planner reads them (never stored: the creating step writes the real ones). */
const asDraftRows = (drafts: readonly DraftWrite[]): SchemaDraftRow[] => {
  const now = new Date();
  return drafts.map((draft, index) => ({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    change_set_id: '00000000-0000-4000-8000-000000000000',
    definition_id: draft.definitionId,
    kind: draft.kind,
    api_key: draft.apiKey,
    base_version: draft.baseVersion,
    definition: draft.definition as unknown as SchemaDraftRow['definition'],
    shared: draft.shared,
    version: 1,
    updated_by_type: 'system',
    updated_by_id: null,
    created_at: now,
    updated_at: now,
  }));
};

/** The view with the drafts applied: the definitions entries are validated and hashed against. */
const proposedView = (
  context: ChangeSetServiceContext,
  drafts: readonly DraftWrite[],
  hashes: Map<string, string>,
) => {
  const network = context.snapshot.network;
  const byId = new Map(network.definitions.map((active) => [active.definition.id, active]));
  for (const draft of drafts) {
    const active = byId.get(draft.definitionId);
    if (draft.definition === null) {
      byId.delete(draft.definitionId);
      continue;
    }
    const hash = hashes.get(draft.definitionId) ?? draft.definitionId;
    byId.set(draft.definitionId, {
      definition: draft.definition,
      siteId: active ? active.siteId : draft.shared ? null : context.site.id,
      // A set never changes a home (plan shared-content D1): the family's stays where this instance keeps it.
      homeSiteId: active?.homeSiteId ?? null,
      version: (active?.version ?? 0) + 1,
      // Validators are cached by revision ID: a proposal's is its content hash.
      revisionId: `proposed:${hash}`,
      hash,
      activatedAt: new Date(0),
    });
  }
  return buildSnapshot(network.version + 1, [...byId.values()], network.locales, context.site.id);
};

type PlannedDraft = Awaited<ReturnType<typeof planDrafts>>[number];
type PlanDiff = Pick<DefinitionPlanItem, 'breaking' | 'destructive' | 'changes' | 'olderClientsEffects'>;

/** What a planned draft changes, as the plan item shows it. */
const diffOf = (plan: PlannedDraft): PlanDiff => ({
  breaking: plan.plan?.summary.breaking ?? false,
  destructive: plan.plan?.summary.destructive ?? false,
  changes: (plan.plan?.changes ?? []).map((change) => ({
    kind: change.kind,
    fieldId: (change as { fieldId?: string }).fieldId ?? null,
    breaking: change.breaking,
    destructive: change.destructive,
  })),
  olderClientsEffects: olderClientsEffectsOf(plan.plan?.changes),
});

/**
 * The diff of each dependency that differs here (a conflict): what taking the upstream's version would change,
 * planned on its own (it is not part of the arrived set unless the puller chooses it).
 */
const planDiffers = async (
  context: ChangeSetServiceContext,
  records: readonly PromotionDefinitionRecord[],
  decided: readonly Decided[],
): Promise<Map<string, PlanDiff>> => {
  const differing = decided.flatMap(({ item }) =>
    item?.reason === 'definitionDiffers' && item.after ? [item] : [],
  );
  const diffs = new Map<string, PlanDiff>();
  for (const item of differing) {
    const record = records.find((candidate) => candidate.id === item.id);
    const active = context.snapshot.network.byId.get(item.id);
    if (!record || !active) {
      continue;
    }
    const [plan] = await planDrafts(context, asDraftRows([draftOf(record, active, item.after)]));
    if (plan) {
      diffs.set(item.id, diffOf(plan));
    }
  }
  return diffs;
};

/** Plans the bundle's definitions (see the module comment). */
export const planDefinitions = async (
  context: ChangeSetServiceContext,
  records: readonly PromotionDefinitionRecord[],
  overwrite: readonly PromotionOverwrite[],
  pinKey: Buffer,
): Promise<DefinitionsPlan> => {
  const pinning: DefinitionPinning = { pinKey, siteId: context.site.id };
  const decided = await Promise.all(
    records.map((record) => decideRecord(context, record, overwrite, pinning)),
  );
  const drafts = decided.flatMap((entry) => (entry.draft ? [entry.draft] : []));
  const planned = drafts.length > 0 ? await planDrafts(context, asDraftRows(drafts)) : [];
  const byDefinition = new Map(planned.map((plan) => [plan.draft.definition_id, plan]));
  const differs = await planDiffers(context, records, decided);
  const listed = decided.flatMap((entry) => (entry.item ? [entry.item] : []));
  const items = listed.map((item): DefinitionPlanItem => {
    const diff = differs.get(item.id);
    if (diff) {
      return { ...item, ...diff };
    }
    const plan = byDefinition.get(item.id);
    if (!plan) {
      return item;
    }
    const issues = plan.issues;
    return {
      ...item,
      ...(issues.length > 0 ? { action: 'conflict' as const, reason: 'invalid' as const } : {}),
      issues,
      ...diffOf(plan),
    };
  });
  const hashes = new Map(
    await Promise.all(
      drafts.flatMap((draft) =>
        draft.definition
          ? [hashDefinition(draft.definition).then((hash) => [draft.definitionId, hash] as const)]
          : [],
      ),
    ),
  );
  const otherSets = (
    await schemaDraftsRepository.findOtherActiveSets(
      drafts.map((draft) => draft.definitionId),
      '00000000-0000-4000-8000-000000000000',
      context.db,
    )
  ).map((row) => ({ id: row.id, title: row.title, definitionId: row.definition_id }));
  return {
    items,
    drafts,
    proposed: proposedView(context, drafts, hashes),
    otherSets,
    changedIds: planned.filter((plan) => plan.plan !== null).map((plan) => plan.draft.definition_id),
  };
};
