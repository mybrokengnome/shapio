import type { SyncConflictReason, SyncSkipReason } from '@shapio/schema';
import type { PublicationAction } from './publishingTypes.js';
import type { LensEffect, OlderClients } from './usageTypes.js';

/**
 * Pulling a change set from another instance (plan promotion, ADR 0016), mirroring the TypeBox route schemas in
 * apps/api/src/routes/admin/{environments,promotions,promotionExport}/schemas.ts and
 * apps/api/src/content/promotion/format.ts. An environment is an upstream instance this workspace pulls shipped
 * change sets from; a promotion is one pull. Dates are ISO-8601 strings.
 */

/** A pull's states (`PROMOTION_STATUSES` on the server). */
export const PROMOTION_STATUSES = [
  'queued',
  'fetching',
  'planning',
  'transferring',
  'creating',
  'done',
  'refused',
  'failed',
  'canceled',
] as const;
export type PromotionStatus = (typeof PROMOTION_STATUSES)[number];

/** States a pull is still running in. */
export const ACTIVE_PROMOTION_STATUSES = [
  'queued',
  'fetching',
  'planning',
  'transferring',
  'creating',
] as const satisfies readonly PromotionStatus[];

/** States a pull can be canceled in (nothing is created yet). */
export const CANCELABLE_PROMOTION_STATUSES = [
  'queued',
  'fetching',
  'planning',
  'transferring',
] as const satisfies readonly PromotionStatus[];

/** Error codes of the feature (`ShapioApiError.code`). */
export const PROMOTION_ERROR_CODES = {
  /** The upstream set has no snapshot, or its schema history from before 0.9.0 is missing. */
  notExportable: 'PROMOTION_NOT_EXPORTABLE',
  /** Upstream and this instance run different major.minor versions. */
  versionMismatch: 'PROMOTION_VERSION_MISMATCH',
  /** The environment is this instance's own workspace. */
  environmentIsSelf: 'ENVIRONMENT_IS_SELF',
  /** The environment is another workspace of this instance. */
  sameInstance: 'ENVIRONMENT_SAME_INSTANCE',
  /** Plain http to an address that is not an allowed private one. */
  insecureUrl: 'ENVIRONMENT_INSECURE_URL',
  /** An open or shipped set here already holds the upstream set (`details.changeSetId`). */
  alreadyPulled: 'PROMOTION_ALREADY_PULLED',
  /** At ship: this workspace's content is not the state the pull expected. */
  targetMoved: 'PROMOTION_TARGET_MOVED',
  /** Over a bundle, line, depth, record, or media cap. */
  tooLarge: 'PROMOTION_TOO_LARGE',
  /** A bundle line that is not a valid record. */
  bundleInvalid: 'PROMOTION_BUNDLE_INVALID',
  /** The pull found conflicts the request did not choose to overwrite. */
  refused: 'PROMOTION_REFUSED',
  /** The upstream answered with an error or something the export endpoints do not send. */
  upstreamFailed: 'PROMOTION_UPSTREAM_FAILED',
  /** A retried pull downloaded a bundle other than the one it planned. */
  bundleChanged: 'PROMOTION_BUNDLE_CHANGED',
  /** The environment is turned off: nothing is fetched or pulled through it. */
  environmentDisabled: 'ENVIRONMENT_DISABLED',
} as const;

// ---- Provenance (`PromotedFromSchema`) ----

/** One instance a set passed through: where it shipped, as which set, in which snapshot. */
export type PromotionHop = {
  /** The environment it was pulled through; null for the origin. */
  environmentName: string | null;
  url: string;
  /** The workspace key on that instance. */
  siteKey: string;
  changeSetId: string;
  title: string;
  shippedSeq: number;
};

/** A pulled set's origin and every instance it passed through since, oldest first. */
export type PromotedFrom = {
  origin: PromotionHop;
  via: PromotionHop[];
  /** The pull that created the set here. */
  promotionId: string;
  /** sha256 of the bundle as received (`sha256:<hex>`). */
  bundleDigest: string;
};

// ---- Environments (`/api/admin/environments`) ----

/** The read token is never returned: `hasSecret` and `secretEnvRef` say how it is stored. */
export type Environment = {
  id: string;
  name: string;
  position: number;
  url: string;
  /** The workspace key on the upstream instance. */
  upstreamSiteKey: string;
  hasSecret: boolean;
  /** The token is read from this server variable (`${ENV:NAME}`); null when stored encrypted. */
  secretEnvRef: string | null;
  /** A token is stored but cannot be read (the server's encryption key changed): set it again. */
  secretUnreadable: boolean;
  allowPrivateNetwork: boolean;
  enabled: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type CreateEnvironmentInput = {
  name: string;
  url: string;
  upstreamSiteKey: string;
  /** The upstream's read token (a token whose role holds only `changes.export`), or `${ENV:NAME}`. */
  token: string;
  allowPrivateNetwork?: boolean;
  enabled?: boolean;
  position?: number;
};

/** Only what changes; `token` only to replace it. */
export type UpdateEnvironmentInput = Partial<CreateEnvironmentInput> & { expectedVersion: number };

/** The upstream's `GET /api/admin/promotion-export/capabilities`. */
export type UpstreamCapabilities = {
  shapioVersion: string;
  workspace: { key: string; name: string };
  /** `<schemaId>:<version>` of the upstream's schema (shown only). */
  schemaVersion: string;
  /** The upstream workspace's newest snapshot number. */
  snapshot: number | null;
  /** The token's role holds `changes.export` and nothing else. */
  exportOnly: boolean;
};

export type EnvironmentCheckName = 'reach' | 'version' | 'workspace' | 'exportOnly';

/** One check of a test; a failed `warning` passes but asks for attention. */
export type EnvironmentCheck = {
  name: EnvironmentCheckName;
  ok: boolean;
  level: 'error' | 'warning';
  code: string | null;
  /** Plain text from the server. */
  message: string;
};

/** `POST /environments/:id/test`: `ok` when no error-level check failed; `upstream` null when unreachable. */
export type EnvironmentTestResult = {
  ok: boolean;
  checks: EnvironmentCheck[];
  upstream: UpstreamCapabilities | null;
};

/** One shipped set on the upstream. */
export type IncomingChangeSet = {
  id: string;
  title: string;
  shippedAt: string;
  shippedSeq: number;
  /** Items as shipped (entry items count every locale). */
  counts: { entries: number; schema: number };
  /** The set's own provenance when it was pulled to the upstream from another instance. */
  promotedFrom: PromotedFrom | null;
  /** A set here holds it already (it was pulled), with that set's status. */
  pulled: { changeSetId: string; status: string } | null;
};

export type IncomingPage = { items: IncomingChangeSet[]; nextCursor: string | null };
export type IncomingQuery = { cursor?: string };

// ---- The plan of a pull (`PromotionPlanSchema`) ----

export type PromotionIssue = { path: string; code: string; message: string };

/** Why a definition conflicts (or is skipped); `definitionDiffers`: a dependency that differs here. */
export type PromotionDefinitionReason =
  SyncSkipReason | SyncConflictReason | 'otherWorkspace' | 'otherScope' | 'invalid' | 'definitionDiffers';

export type PromotionPlanDefinition = {
  id: string;
  kind: string;
  /** `network`: shared with every workspace; `site`: this workspace's own. */
  scope: 'network' | 'site';
  apiKey: string | null;
  action: 'create' | 'update' | 'delete' | 'skip' | 'conflict';
  /**
   * Why it is skipped or conflicts (`PromotionDefinitionReason`, typed open so newer reasons still read); null
   * otherwise.
   */
  reason: string | null;
  baseVersion: number | null;
  breaking: boolean;
  destructive: boolean;
  changes: Array<{ kind: string; fieldId: string | null; breaking: boolean; destructive: boolean }>;
  /** Per change, in order: what a client on the schema version before it sees. */
  olderClientsEffects: LensEffect[];
  issues: PromotionIssue[];
  /** This workspace's active definition now (null when it has none). */
  before: Record<string, unknown> | null;
  /** The upstream's (null: the set deletes it). */
  after: Record<string, unknown> | null;
  /** Not changed by the set: its entries need it (created here when missing, a conflict when it differs). */
  dependency: boolean;
  /**
   * Opaque pin of the definition here now (`pin:<hex>`; never a hash of it). Send `{ definitionId: id,
   * targetPin }` in `overwrite` to use the upstream's version of a dependency that differs (`definitionDiffers`).
   */
  targetPin: string;
  /** The upstream's version was chosen over the different one here: the arrived set updates it. */
  overwrite: boolean;
};

export type PromotionPlanField = {
  fieldId: string;
  apiKey: string;
  label: string;
  before: unknown;
  after: unknown;
};

export type PromotionPlanEntryStatus = 'added' | 'updated' | 'unchanged' | 'conflict';

/** Why an entry conflicts. */
export type PromotionEntryReason =
  | 'changedOnTarget'
  | 'missingOnTarget'
  | 'otherWorkspace'
  | 'otherModel'
  | 'deletedOnTarget'
  | 'missingTarget'
  | 'invalidOnTarget'
  | 'uniqueTaken'
  | 'localeMissing'
  | 'invalidItemIds'
  | 'pendingInOtherSet';

export type PromotionPlanEntry = {
  /** The entry here (a singleton maps to this workspace's own). */
  entryId: string;
  upstreamEntryId: string;
  modelId: string;
  modelApiKey: string | null;
  /**
   * The entry's title under the schema the set forms; null when it has none, the caller may not read the title
   * field, or the entry belongs to another workspace.
   */
  title: string | null;
  locale: string;
  upstreamLocale: string;
  action: PublicationAction;
  status: PromotionPlanEntryStatus;
  /** Why it conflicts (`PromotionEntryReason`, typed open so newer reasons still read); null otherwise. */
  reason: string | null;
  /** Server text that narrows the reason down; null when there is none. */
  detail: string | null;
  /** Opaque pin of this workspace's published content now: send it back in `overwrite` to replace it. */
  targetPin: string;
  /** The request chose to overwrite this workspace's content. */
  overwrite: boolean;
  /** The ship will publish but leave this workspace's draft as it is (it has unpublished edits). */
  draftKept: boolean;
  /** Before: this workspace's published content; after: the upstream's; through the caller's read mask. */
  fields: PromotionPlanField[];
};

export type PromotionPlanMediaConflict = {
  assetId: string;
  reason: 'otherWorkspace' | 'checksum' | 'typeNotAllowed';
  detail: string | null;
};

export type PromotionRefusedRight = {
  kind: 'model' | 'definition' | 'schema';
  id: string | null;
  apiKey: string | null;
  action: string;
  /** Plain text from the server. */
  message: string;
};

export type PromotionPlan = {
  upstream: {
    url: string;
    siteKey: string;
    shapioVersion: string;
    schemaVersion: string;
    changeSet: {
      id: string;
      title: string;
      description: string;
      shippedSeq: number;
      shippedAt: string;
      promotedFrom: PromotedFrom | null;
    };
  };
  bundleDigest: string;
  definitions: PromotionPlanDefinition[];
  entries: PromotionPlanEntry[];
  media: {
    files: Array<{ assetId: string; filename: string; mimeType: string; sizeBytes: number }>;
    folders: number;
    conflicts: PromotionPlanMediaConflict[];
  };
  permissions: { refused: PromotionRefusedRight[] };
  /** What shipping the arrived set here will ask to acknowledge. */
  acknowledgements: { breaking: boolean; destructive: boolean };
  /** Readers on older schema versions and what they see once the arrived set ships. */
  olderClients: OlderClients;
  target: {
    schemaVersion: number;
    snapshot: number;
    openSetsTouchingSameDefinitions: Array<{ id: string; title: string; definitionId: string }>;
  };
  /** Conflicts the request did not choose to overwrite. */
  conflicts: number;
  ok: boolean;
};

// ---- Pulls (`/api/admin/promotions`) ----

/** Replace this workspace's content of one entry locale with the upstream's (`targetPin` from the plan). */
export type PromotionEntryOverwrite = { entryId: string; locale: string; targetPin: string };

/**
 * Use the upstream's version of a definition the set's entries need where this workspace's differs
 * (`definitionDiffers`); `targetPin` is the plan's pin of the definition here.
 */
export type PromotionDefinitionOverwrite = { definitionId: string; targetPin: string };

export type PromotionOverwrite = PromotionEntryOverwrite | PromotionDefinitionOverwrite;

export type DryRunInput = { changeSetId: string; overwrite?: PromotionOverwrite[] };

export type PullChangeSetInput = {
  environmentId: string;
  /** The upstream's change set ID. */
  changeSetId: string;
  overwrite?: PromotionOverwrite[];
};

/** `PromotionPlanSummarySchema`: what a pull keeps of its plan. */
export type PromotionPlanSummary = {
  bundleDigest: string;
  ok: boolean;
  conflicts: number;
  definitions: Array<{
    id: string;
    kind: string;
    action: PromotionPlanDefinition['action'];
    reason: string | null;
    dependency: boolean;
  }>;
  entries: Array<{
    entryId: string;
    modelId: string;
    locale: string;
    action: PublicationAction;
    status: PromotionPlanEntryStatus;
    reason: string | null;
  }>;
  media: { files: number; folders: number; conflicts: Array<{ assetId: string; reason: string }> };
  permissions: { refused: Array<{ kind: string; id: string | null; action: string }> };
};

export type Promotion = {
  id: string;
  /** Null once the environment is deleted. */
  environmentId: string | null;
  environmentName: string;
  upstreamChangeSetId: string;
  upstreamTitle: string;
  status: PromotionStatus;
  overwrite: PromotionOverwrite[];
  /**
   * What the plan it pulled with decided (kept when refused, so the conflicts can be shown): IDs, actions,
   * statuses and reasons only, never titles, field values or definitions (run a dry run for those).
   */
  plan: PromotionPlanSummary | null;
  /** Plain text, at most 2 KB. */
  error: { code: string; message: string; details?: unknown } | null;
  /** The arrived change set, once created. */
  changeSetId: string | null;
  requestedBy: string | null;
  requestedByToken: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

export type PromotionQuery = { changeSetId?: string; environmentId?: string };
