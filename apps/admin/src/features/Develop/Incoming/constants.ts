import type {
  PromotionPlanDefinition,
  PromotionPlanEntry,
  PromotionPlanMediaConflict,
  PromotionStatus,
} from '@shapio/client';
import type { StatusTone } from '@/components/StatusChip';

type Display = { labelKey: string; tone: StatusTone };

const isKnown = <T extends object>(map: T, key: string): key is Extract<keyof T, string> =>
  Object.hasOwn(map, key);

/** How a pull's status reads (on Incoming rows and the pull panel). */
export const PROMOTION_STATUS_DISPLAY = {
  queued: { labelKey: 'incoming.statuses.queued', tone: 'progress' },
  fetching: { labelKey: 'incoming.statuses.fetching', tone: 'progress' },
  planning: { labelKey: 'incoming.statuses.planning', tone: 'progress' },
  transferring: { labelKey: 'incoming.statuses.transferring', tone: 'progress' },
  creating: { labelKey: 'incoming.statuses.creating', tone: 'progress' },
  done: { labelKey: 'incoming.statuses.done', tone: 'success' },
  refused: { labelKey: 'incoming.statuses.refused', tone: 'warning' },
  failed: { labelKey: 'incoming.statuses.failed', tone: 'danger' },
  canceled: { labelKey: 'incoming.statuses.canceled', tone: 'muted' },
} as const satisfies Record<PromotionStatus, Display>;

/** The running steps in order, for the pull's progress line ("Step 2 of 5"). */
export const PROMOTION_STEPS = [
  'queued',
  'fetching',
  'planning',
  'transferring',
  'creating',
] as const satisfies readonly PromotionStatus[];

export const DEFINITION_ACTION_DISPLAY = {
  create: { labelKey: 'incoming.definitions.decisions.create', tone: 'success' },
  update: { labelKey: 'incoming.definitions.decisions.update', tone: 'neutral' },
  delete: { labelKey: 'incoming.definitions.decisions.delete', tone: 'warning' },
  skip: { labelKey: 'incoming.definitions.decisions.skip', tone: 'muted' },
  conflict: { labelKey: 'incoming.definitions.decisions.conflict', tone: 'danger' },
} as const satisfies Record<PromotionPlanDefinition['action'], Display>;

/** Why a definition is skipped or conflicts; read through `definitionReasonKey`. */
const DEFINITION_REASON_KEYS = {
  alreadyApplied: 'incoming.definitions.reasons.alreadyApplied',
  unchangedLocally: 'incoming.definitions.reasons.alreadyApplied',
  alreadyDeleted: 'incoming.definitions.reasons.alreadyDeleted',
  remoteOnly: 'incoming.definitions.reasons.remoteOnly',
  deletedLocallyWithoutPrune: 'incoming.definitions.reasons.deletedOnTarget',
  changedOnBoth: 'incoming.definitions.reasons.changedOnBoth',
  deletedOnTarget: 'incoming.definitions.reasons.deletedOnTarget',
  existsOnTarget: 'incoming.definitions.reasons.existsOnTarget',
  changedOnTargetBeforeDelete: 'incoming.definitions.reasons.changedOnTargetBeforeDelete',
  otherWorkspace: 'incoming.definitions.reasons.otherWorkspace',
  otherScope: 'incoming.definitions.reasons.otherScope',
  invalid: 'incoming.definitions.reasons.invalid',
  definitionDiffers: 'incoming.definitions.reasons.definitionDiffers',
  staleOverwrite: 'incoming.staleOverwrite',
} as const;

/** The label key of a definition's reason; a reason this admin doesn't know reads generically. */
export const definitionReasonKey = (reason: string) =>
  isKnown(DEFINITION_REASON_KEYS, reason)
    ? DEFINITION_REASON_KEYS[reason]
    : 'incoming.definitions.reasons.other';

export const ENTRY_STATUS_DISPLAY = {
  added: { labelKey: 'incoming.entries.outcomes.added', tone: 'success' },
  updated: { labelKey: 'incoming.entries.outcomes.updated', tone: 'neutral' },
  unchanged: { labelKey: 'incoming.entries.outcomes.unchanged', tone: 'muted' },
  conflict: { labelKey: 'incoming.entries.outcomes.conflict', tone: 'danger' },
  restricted: { labelKey: 'incoming.entries.outcomes.restricted', tone: 'muted' },
} as const satisfies Record<PromotionPlanEntry['status'], Display>;

/** Why an entry conflicts; read through `entryReasonKey`. */
const ENTRY_REASON_KEYS = {
  changedOnTarget: 'incoming.entries.reasons.changedOnTarget',
  missingOnTarget: 'incoming.entries.reasons.missingOnTarget',
  otherWorkspace: 'incoming.entries.reasons.otherWorkspace',
  otherModel: 'incoming.entries.reasons.otherModel',
  deletedOnTarget: 'incoming.entries.reasons.deletedOnTarget',
  missingTarget: 'incoming.entries.reasons.missingTarget',
  invalidOnTarget: 'incoming.entries.reasons.invalidOnTarget',
  uniqueTaken: 'incoming.entries.reasons.uniqueTaken',
  localeMissing: 'incoming.entries.reasons.localeMissing',
  invalidItemIds: 'incoming.entries.reasons.invalidItemIds',
  pendingInOtherSet: 'incoming.entries.reasons.pendingInOtherSet',
  homeElsewhere: 'incoming.entries.reasons.homeElsewhere',
  staleOverwrite: 'incoming.staleOverwrite',
} as const;

/** The label key of an entry's reason; a reason this admin doesn't know reads generically. */
export const entryReasonKey = (reason: string) =>
  isKnown(ENTRY_REASON_KEYS, reason) ? ENTRY_REASON_KEYS[reason] : 'incoming.entries.reasons.other';

/**
 * Reasons whose server text names what failed (the field, the missing target, the model): the plan carries those
 * specifics as text only, so the card shows it under the sentence.
 */
const REASONS_WITH_SPECIFICS: ReadonlySet<string> = new Set([
  'invalidOnTarget',
  'uniqueTaken',
  'missingTarget',
  'otherModel',
]);

/**
 * Whether the card shows the server's text under the reason's sentence: for a reason this admin has no sentence
 * for, and for one whose specifics only that text names.
 */
export const showsEntryReasonDetail = (reason: string) =>
  !isKnown(ENTRY_REASON_KEYS, reason) || REASONS_WITH_SPECIFICS.has(reason);

export const MEDIA_CONFLICT_KEYS = {
  otherWorkspace: 'incoming.media.reasons.otherWorkspace',
  checksum: 'incoming.media.reasons.checksum',
  typeNotAllowed: 'incoming.media.reasons.typeNotAllowed',
} as const satisfies Record<PromotionPlanMediaConflict['reason'], string>;
