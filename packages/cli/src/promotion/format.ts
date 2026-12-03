import {
  isDefinitionOverwritable,
  isOverwritable,
  type Environment,
  type EnvironmentTestResult,
  type IncomingChangeSet,
  type PromotionDryRun,
  type PromotionPlan,
  type PromotionPlanDefinition,
  type PromotionPlanEntry,
  type PromotionPlanSummary,
} from '@shapio/client';
import { definitionReasonText, entryReasonText, mediaReasonText } from './reasons.js';

/**
 * Plain-text output of the pull commands: environments, test results, incoming sets, and a pull's plan. Lines
 * name definitions by API ID and entries by ID and locale. A token is never part of any of it.
 */

const plural = (count: number, one: string, other: string) => `${count} ${count === 1 ? one : other}`;

/**
 * A value as one short line of JSON (long values cut, so a rich text diff stays readable). A cut string keeps
 * its closing quote after the ellipsis, so it still reads as one string.
 */
export const showValue = (value: unknown, limit = 80): string => {
  if (value === undefined || value === null) {
    return '(empty)';
  }
  const text = JSON.stringify(value);
  if (text.length <= limit) {
    return text;
  }
  return typeof value === 'string' ? `${text.slice(0, limit - 4)}..."` : `${text.slice(0, limit - 3)}...`;
};

const tokenState = (environment: Environment) => {
  if (environment.secretUnreadable) {
    return 'token unreadable, set it again';
  }
  if (environment.secretEnvRef) {
    return `token from ${environment.secretEnvRef}`;
  }
  return environment.hasSecret ? 'token stored' : 'no token';
};

/** `name<TAB>url<TAB>workspace <key><TAB>token state[<TAB>disabled]`, one line per environment. */
export const formatEnvironments = (environments: readonly Environment[]): string =>
  environments.length === 0
    ? 'No environments. Add one with: shapio environments add\n'
    : environments
        .map((environment) =>
          [
            environment.name,
            environment.url,
            `workspace ${environment.upstreamSiteKey}`,
            tokenState(environment),
            ...(environment.enabled ? [] : ['disabled']),
          ].join('\t'),
        )
        .map((line) => `${line}\n`)
        .join('');

export const formatTestResult = (environment: Environment, result: EnvironmentTestResult): string => {
  const lines = [`${environment.name} (${environment.url})`];
  if (result.upstream) {
    const { upstream } = result;
    lines.push(
      `  Shapio ${upstream.shapioVersion}, workspace ${upstream.workspace.key} (${upstream.workspace.name}), ` +
        `snapshot ${upstream.snapshot ?? 'none'}`,
    );
  }
  for (const check of result.checks) {
    const state = check.ok ? 'ok' : check.level;
    lines.push(`  ${state.padEnd(7)} ${check.name}: ${check.message}`);
  }
  lines.push(result.ok ? 'Ready to pull from this environment.' : 'Pulls from this environment would fail.');
  return `${lines.join('\n')}\n`;
};

const pulledState = (set: IncomingChangeSet) =>
  set.pulled ? `pulled as ${set.pulled.changeSetId} (${set.pulled.status})` : 'not pulled';

/** `id<TAB>snapshot N<TAB>shipped at<TAB>counts<TAB>title<TAB>pulled state`, one line per set. */
export const formatIncoming = (sets: readonly IncomingChangeSet[]): string =>
  sets.length === 0
    ? 'No shipped change sets on this environment.\n'
    : sets
        .map(
          (set) =>
            [
              set.id,
              `snapshot ${set.shippedSeq}`,
              set.shippedAt,
              `${plural(set.counts.schema, 'schema change', 'schema changes')}, ${plural(set.counts.entries, 'entry', 'entries')}`,
              set.title,
              pulledState(set),
            ].join('\t') + '\n',
        )
        .join('');

type RawField = { id?: unknown; apiKey?: unknown };

const textOf = (value: unknown) => (typeof value === 'string' ? value : undefined);

const fieldsOf = (definition: Record<string, unknown> | null): RawField[] =>
  Array.isArray(definition?.fields) ? (definition.fields as RawField[]) : [];

const fieldName = (field: RawField) => textOf(field.apiKey) ?? textOf(field.id) ?? '?';

/** A field's stable ID, else its API ID (a definition always has IDs; this only guards odd input). */
const fieldKey = (field: RawField) => textOf(field.id) ?? fieldName(field);

/**
 * What taking the upstream's version of a definition would change here, field by field (by stable ID), and
 * which other settings differ: `title: different here`, `summary: only upstream`, `subtitle: only here`.
 */
const definitionDiffLines = (
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): string[] => {
  const here = new Map(fieldsOf(before).map((field) => [fieldKey(field), field]));
  const upstream = new Map(fieldsOf(after).map((field) => [fieldKey(field), field]));
  const lines: string[] = [];
  for (const [id, field] of upstream) {
    const mine = here.get(id);
    if (!mine) {
      lines.push(`${fieldName(field)}: only upstream`);
    } else if (JSON.stringify(mine) !== JSON.stringify(field)) {
      lines.push(`${fieldName(field)}: different here`);
    }
  }
  for (const [id, field] of here) {
    if (!upstream.has(id)) {
      lines.push(`${fieldName(field)}: only here`);
    }
  }
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  keys.delete('fields');
  for (const key of [...keys].sort()) {
    if (JSON.stringify(before?.[key]) !== JSON.stringify(after?.[key])) {
      lines.push(`${key}: ${showValue(before?.[key])} here, ${showValue(after?.[key])} upstream`);
    }
  }
  return lines;
};

const definitionStatus = (item: PromotionPlanDefinition) => (item.overwrite ? 'overwrite' : item.action);

const definitionLine = (item: PromotionPlanDefinition) => {
  const name = `${item.kind} ${item.apiKey ?? item.id}`;
  const scope = item.scope === 'network' ? ' (shared)' : '';
  const flags = [item.breaking ? 'breaking' : '', item.destructive ? 'destructive' : ''].filter(Boolean);
  const reason = item.reason ? `: ${definitionReasonText(item.reason)}` : '';
  const marks = flags.length > 0 ? ` [${flags.join(', ')}]` : '';
  const needed = item.dependency ? ", needed by this set's entries" : '';
  const lines = [`  ${definitionStatus(item).padEnd(9)} ${name}${scope}${needed}${reason}${marks}`];
  if (isDefinitionOverwritable(item.reason) || item.overwrite) {
    lines.push(...definitionDiffLines(item.before, item.after).map((line) => `      ${line}`));
  }
  for (const issue of item.issues) {
    lines.push(`      ${issue.path}: ${issue.message}`);
  }
  return lines;
};

/** How an entry is named: its ID and locale here, the model's API ID, and its upstream ID when it differs. */
export const entryName = (item: PromotionPlanEntry) => {
  const model = item.modelApiKey ?? item.modelId;
  const upstream = item.upstreamEntryId === item.entryId ? '' : ` (upstream ${item.upstreamEntryId})`;
  const title = item.title ? ` "${item.title}"` : '';
  return `${model}${title} ${item.entryId}/${item.locale}${upstream}`;
};

/** Types whose stored value reads badly as JSON: the server's summary is shown instead (as the admin does). */
const SUMMARIZED_TYPES: ReadonlySet<string> = new Set([
  'richtext',
  'media',
  'relation',
  'component',
  'dynamiczone',
  'code',
]);

/** One side of a planned field: its summary for structured types, else its stored value. */
const sideOf = (field: PromotionPlanEntry['fields'][number], side: 'before' | 'after') => {
  const summary = SUMMARIZED_TYPES.has(field.type) ? field.summary[side] : null;
  return summary === null ? showValue(field[side]) : showValue(summary);
};

const entryLines = (item: PromotionPlanEntry) => {
  const status = item.overwrite ? 'overwrite' : item.status;
  const reason = item.reason ? `: ${entryReasonText(item.reason, item.detail)}` : '';
  const lines = [`  ${status.padEnd(9)} ${item.action} ${entryName(item)}${reason}`];
  if (item.status === 'conflict' || item.overwrite) {
    for (const field of item.fields) {
      lines.push(`      ${field.apiKey}: ${sideOf(field, 'before')} -> ${sideOf(field, 'after')}`);
    }
  }
  if (item.draftKept) {
    lines.push('      the draft here has other edits: it stays as it is');
  }
  return lines;
};

const mediaLines = (plan: PromotionPlan) => {
  const { files, folders, conflicts } = plan.media;
  if (files.length === 0 && folders === 0 && conflicts.length === 0) {
    return [];
  }
  return [
    `Media: ${plural(files.length, 'file', 'files')} to download, ${plural(folders, 'folder', 'folders')}`,
    ...conflicts.map((conflict) => {
      // A folder's conflict says so in its detail (the plan lists folders with assets).
      const folder = conflict.detail?.startsWith('folder:') === true;
      const detail = folder ? null : conflict.detail;
      return `  conflict  ${folder ? 'folder' : 'asset'} ${conflict.assetId}: ${mediaReasonText(conflict.reason, detail)}`;
    }),
  ];
};

const shipLines = (plan: PromotionPlan) => {
  const lines: string[] = [];
  const asks = [
    plan.acknowledgements.breaking ? 'breaking' : '',
    plan.acknowledgements.destructive ? 'destructive' : '',
  ].filter(Boolean);
  if (asks.length > 0) {
    lines.push(`Shipping it here asks to acknowledge ${asks.join(' and ')} changes.`);
  }
  const olderVersions = plan.olderClients.versions.filter((version) =>
    version.definitions.some(
      (definition) => definition.effect !== null && definition.effect !== 'transparent',
    ),
  );
  if (olderVersions.length > 0) {
    lines.push(
      `Clients on ${plural(olderVersions.length, 'older schema version', 'older schema versions')} ` +
        `(${olderVersions.map((version) => version.schemaVersion).join(', ')}) read some fields differently after it ships.`,
    );
  }
  for (const open of plan.target.openSetsTouchingSameDefinitions) {
    lines.push(
      `Open change set "${open.title}" (${open.id}) here changes the same definition ${open.definitionId}.`,
    );
  }
  return lines;
};

const RESTRICTED_TEXT = 'you cannot read every field of these types here';

/**
 * What a refused pull kept of its plan: the conflicts and missing rights by ID (the pull keeps no reasons,
 * titles, or content; a dry run shows them).
 */
export const formatPlanSummary = (summary: PromotionPlanSummary): string => {
  const restricted =
    summary.restrictedEntries > 0
      ? [`  ${plural(summary.restrictedEntries, 'entry', 'entries')} not shown: ${RESTRICTED_TEXT}`]
      : [];
  const lines = [
    ...summary.definitions
      .filter((item) => item.action === 'conflict')
      .map((item) => `  content type ${item.id}: conflict`),
    ...summary.entries
      .filter((item) => item.status === 'conflict')
      .map((item) => `  entry ${item.entryId} (${item.locale}): conflict`),
    ...restricted,
    ...summary.media.conflicts.map((item) => `  media ${item.assetId}: ${mediaReasonText(item.reason)}`),
    ...summary.permissions.refused.map(
      (right) => `  missing right: ${right.kind} ${right.id ?? ''} ${right.action}`,
    ),
  ];
  return `${['What stopped it (run the dry run again for details):', ...lines].join('\n')}\n`;
};

type TargetMovedItem = { itemId?: unknown; entryId?: unknown; locale?: unknown };

/**
 * The entries a ship found changed here since the pull (409 PROMOTION_TARGET_MOVED `details`): those the
 * shipper may read in full by ID and locale, the others as a count.
 */
export const formatTargetMoved = (details: unknown): string => {
  const { items, hidden } = (details ?? {}) as { items?: unknown; hidden?: unknown };
  const shown = Array.isArray(items) ? (items as TargetMovedItem[]) : [];
  const lines = shown.map((item) => `  entry ${textOf(item.entryId) ?? '?'} (${textOf(item.locale) ?? '?'})`);
  if (typeof hidden === 'number' && hidden > 0) {
    lines.push(`  ${plural(hidden, 'more entry', 'more entries')}: ${RESTRICTED_TEXT}`);
  }
  if (lines.length === 0) {
    return '';
  }
  return `${['Changed here since the pull:', ...lines].join('\n')}\n`;
};

/** Entries the caller may not read in full: counted, never listed (the plan says nothing else about them). */
const restrictedLines = (plan: PromotionPlan) => {
  const count = plan.entries.filter((item) => item.status === 'restricted').length;
  return count === 0 ? [] : [`  ${plural(count, 'entry', 'entries')} not shown: ${RESTRICTED_TEXT}`];
};

/** The plan of a pull, as the dry run prints it. */
export const formatPlan = (plan: PromotionDryRun, environmentName: string): string => {
  const set = plan.upstream.changeSet;
  const lines = [
    `Pull "${set.title}" (${set.id}, upstream snapshot ${set.shippedSeq}) from ${environmentName}`,
  ];
  if (set.promotedFrom) {
    const { origin } = set.promotedFrom;
    lines.push(`  first shipped on ${origin.url} (workspace ${origin.siteKey}) as "${origin.title}"`);
  }
  if (plan.alreadyPulled) {
    // The server sends an empty plan then: the set here is what to look at.
    const { changeSetId, status } = plan.alreadyPulled;
    lines.push(`Already pulled (change set ${changeSetId}, status ${status}): nothing to pull again.`);
    return `${lines.join('\n')}\n`;
  }
  if (plan.definitions.length > 0) {
    lines.push('Schema:', ...plan.definitions.flatMap(definitionLine));
  }
  if (plan.entries.length > 0) {
    const shown = plan.entries.filter((item) => item.status !== 'restricted');
    lines.push('Entries:', ...shown.flatMap(entryLines), ...restrictedLines(plan));
  }
  lines.push(...mediaLines(plan));
  if (plan.permissions.refused.length > 0) {
    lines.push(
      'Rights you are missing here:',
      ...plan.permissions.refused.map(
        (right) => `  ${right.kind} ${right.apiKey ?? right.id ?? ''} ${right.action}: ${right.message}`,
      ),
    );
  }
  lines.push(...shipLines(plan));
  lines.push(
    plan.ok
      ? 'No conflicts: ready to pull.'
      : `${plural(plan.conflicts, 'conflict', 'conflicts')}: nothing is pulled until they are resolved.`,
  );
  const differing = plan.definitions.filter(
    (item) => isDefinitionOverwritable(item.reason) && !item.overwrite,
  );
  if (differing.length > 0) {
    lines.push(
      "This set's entries need content types that differ in this workspace. To use the upstream's version, pass",
      '--use-upstream <API ID> for each of:',
      ...differing.map((item) => `  ${item.apiKey ?? item.id}`),
    );
  }
  const overwritable = plan.entries.filter(
    (item) => item.status === 'conflict' && isOverwritable(item.reason) && !item.overwrite,
  );
  if (overwritable.length > 0) {
    lines.push(
      "To take the upstream's content for these entries here, pass --overwrite <entry ID>/<locale> for each of:",
      ...overwritable.map((item) => `  ${item.entryId}/${item.locale}`),
    );
  }
  return `${lines.join('\n')}\n`;
};
