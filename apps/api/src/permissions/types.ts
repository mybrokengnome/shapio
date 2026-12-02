import type { Database } from '../db/index.js';

/**
 * Principals and policies (ADR 0005). One evaluator serves admin users, app users, tokens and anonymous
 * callers, for REST and GraphQL alike. Package A ships the types and a deny-all evaluator; package B
 * implements roles and the real evaluator against this interface.
 */

/** One role held by an admin user: on one site, or on every site (`siteId` null). */
export type RoleAssignment = { roleId: string; siteId: string | null };

/**
 * An admin user as the session knows them: every role assignment, on any site. Never evaluated directly;
 * `narrowToSite` (permissions/sites.ts) turns it into the `AdminPrincipal` of one request's site.
 */
export type AdminIdentity = {
  adminUserId: string;
  sessionId: string;
  assignments: readonly RoleAssignment[];
};

/**
 * An admin user narrowed to one site (sites plan §H). `roleIds`: roles assigned on this site or on every
 * site; site actions and content actions are evaluated against them. `networkRoleIds`: roles assigned on
 * every site only; network actions (users, roles, schema, audit, sites) are evaluated against them, so a
 * site-only role can never reach the network. `siteId` null: a network route, where `roleIds` equals
 * `networkRoleIds`.
 */
export type AdminPrincipal = {
  kind: 'admin';
  adminUserId: string;
  sessionId: string;
  /** Every assignment, on any site (which sites the admin works on). */
  assignments: readonly RoleAssignment[];
  siteId: string | null;
  roleIds: readonly string[];
  networkRoleIds: readonly string[];
};

/**
 * An app user: an end user of one site (sites plan §H). `roleIds`: the custom app roles assigned to the
 * account; the roles bound to the site's `authenticated` audience (`site_app_roles`) apply on top.
 * `siteId`: the account's site, from the access token's `site` claim; the account acts on no other site.
 */
export type AppUserPrincipal = {
  kind: 'appUser';
  appUserId: string;
  siteId: string;
  roleIds: readonly string[];
};

/** API tokens bind to exactly one role: an admin role or a delivery role. */
export type TokenPrincipal = {
  kind: 'token';
  tokenId: string;
  scope: 'admin' | 'delivery';
  roleId: string;
  /**
   * The token's site; null for a network admin token (its role applies on every site and to network
   * actions). Delivery tokens always have a site.
   */
  siteId: string | null;
  /**
   * The schema version the token is pinned to (plan schema-lenses): a request that names no schema version is
   * served as if it had named this one. Absent or null: no pin.
   */
  pinnedSchemaVersion?: number | null;
};

/**
 * A caller without credentials. On a site route `siteId` is the request's site, and the roles bound to the
 * site's `public` audience (`site_app_roles`) apply. Null before site resolution and on network routes,
 * where an anonymous caller holds no role at all.
 */
export type AnonymousPrincipal = { kind: 'anonymous'; siteId: string | null };

/** Work Shapio does on its own behalf: scheduled jobs, migrations, the worker. Never derived from a request. */
export type SystemPrincipal = { kind: 'system'; component: string };

export type Principal =
  AdminPrincipal | AppUserPrincipal | TokenPrincipal | AnonymousPrincipal | SystemPrincipal;

export const CONTENT_ACTIONS = ['read', 'create', 'update', 'delete', 'publish', 'schemaManage'] as const;
export type ContentAction = (typeof CONTENT_ACTIONS)[number];

/**
 * What a delivery role may grant (plan drafts-mode §1): `read`, and `readDrafts`, which lets a delivery token
 * read draft heads (`?publicationState=draft`, GraphQL `publicationState: DRAFT`) on top of `read`. A
 * `readDrafts` grant always covers every model (no model, condition or field list), so one check per request
 * covers relation targets too. Admin and app roles never hold it; admin principals read drafts without it.
 */
export const DELIVERY_ACTIONS = ['read', 'readDrafts'] as const;
export type DeliveryAction = (typeof DELIVERY_ACTIONS)[number];
export const READ_DRAFTS_ACTION = 'readDrafts' satisfies DeliveryAction;

/** Any action evaluated per model: content actions, and `readDrafts`. */
export type ModelAction = ContentAction | DeliveryAction;

/**
 * Content actions about the schema rather than one site's entries: network roles only for a shared
 * definition; for a site's own definition, the roles that apply on that site (when the principal acts there).
 */
export const NETWORK_CONTENT_ACTIONS: ReadonlySet<ModelAction> = new Set<ModelAction>(['schemaManage']);

/**
 * Actions that are not scoped to one model, in two kinds (sites plan §H):
 * - Network actions are about the whole instance (creating models, managing admin users, roles and sites,
 *   reading the audit log). Only roles assigned on every site grant them: a role held on one site never does,
 *   so a site admin cannot grant themselves other sites.
 * - Site actions are about one site's library, tokens and publishing; any role held on the site grants them.
 */
export const NETWORK_ACTIONS = [
  'schema.create',
  'users.manage',
  'roles.manage',
  'audit.read',
  'sites.manage',
] as const;
export type NetworkAction = (typeof NETWORK_ACTIONS)[number];

/**
 * Network actions a role held on one site also grants for that site alone (plan site-schema, rule 4):
 * `schema.create` creates that site's own definitions. They are checked with `canPerformOnSite` and the
 * request's site; `canPerform` keeps the every-site meaning (shared definitions, locales, the schema lock).
 */
export const SITE_GRANTABLE_ACTION_LIST = ['schema.create'] as const satisfies readonly NetworkAction[];
export type SiteGrantableAction = (typeof SITE_GRANTABLE_ACTION_LIST)[number];
export const SITE_GRANTABLE_ACTIONS: ReadonlySet<GlobalAction> = new Set<GlobalAction>(
  SITE_GRANTABLE_ACTION_LIST,
);

export const SITE_ACTIONS = [
  'tokens.manage',
  // Media library (package G): browse; upload, edit and organize; delete and change visibility.
  'media.read',
  'media.write',
  'media.manage',
  // Publishing (package H): the jobs view and scheduling overview; webhooks; deployment connections;
  // triggering and retrying deployment runs; change sets (schema + content shipped as one snapshot) and
  // shipping them (`changes.ship`, split so an agent's role can prepare change sets but not make them live),
  // and approving them (`changes.approve`, plan approval: a site may require an approved set to ship);
  // exporting shipped sets to instances that pull them (`changes.export`, plan promotion: no role gets it by
  // default, so a token whose role holds only it reads shipped sets and nothing else).
  'publishing.manage',
  'webhooks.manage',
  'deployments.manage',
  'deployments.trigger',
  'changes.manage',
  'changes.ship',
  'changes.approve',
  'changes.export',
  // The site's own settings (plan seo-fields): its SEO defaults.
  'site.settings',
] as const;
export type SiteAction = (typeof SITE_ACTIONS)[number];

export const GLOBAL_ACTIONS = [...NETWORK_ACTIONS, ...SITE_ACTIONS] as const;
export type GlobalAction = (typeof GLOBAL_ACTIONS)[number];

/**
 * Which fields of a component (at any depth) a principal sees: `all`, or only those with `public: true`. Grants
 * name model field IDs only, never a component's fields, so delivery audiences see a component's
 * `public: false` fields under no grant.
 */
export type ComponentFieldVisibility = 'all' | 'public';

/**
 * Field visibility by stable field ID. `all` means every field the schema exposes to this principal kind,
 * a component's fields included. `only`: these top-level fields, and `componentFields` inside components.
 */
export type FieldMask =
  { mode: 'all' } | { mode: 'only'; fieldIds: readonly string[]; componentFields: ComponentFieldVisibility };

/** Enumerated row conditions; compiled to SQL only by content/compiler. Never free-form expressions. */
export type RowCondition = { kind: 'ownedByPrincipal' };

export type RowFilter =
  | RowCondition
  | { kind: 'and'; filters: readonly RowFilter[] }
  | { kind: 'or'; filters: readonly RowFilter[] };

/**
 * Field masks that differ by row: `everyRow` applies to every row the principal may act on, and each `when`
 * entry adds its mask on the rows matching its condition (a grant limited to the principal's own entries
 * that names more fields than the grants reaching every row).
 */
export type RowFieldMasks = {
  everyRow: FieldMask;
  when: ReadonlyArray<{ condition: RowCondition; mask: FieldMask }>;
};

/** Read masks per row (issue #75). */
export type RowReadMasks = RowFieldMasks;

/** Write masks per row (issue #80). */
export type RowWriteMasks = RowFieldMasks;

export type Policy = {
  allowed: boolean;
  /** Extra restriction on which rows the principal may act on. `null` means no restriction. */
  rowFilter: RowFilter | null;
  /**
   * Every field the principal may read on some row (the shape of what it can see, e.g. a GraphQL schema).
   * Values are shown per row: see `rowReadMasks`.
   */
  readMask: FieldMask;
  /** null: `readMask` applies to every row. Otherwise readers apply these per row (never `readMask`). */
  rowReadMasks: RowReadMasks | null;
  /**
   * Every field the principal may write on some row (the shape of what it can send, e.g. GraphQL inputs).
   * Writes are checked per row: see `rowWriteMasks`.
   */
  writeMask: FieldMask;
  /** null: `writeMask` applies to every row. Otherwise writes check these per row (never `writeMask`). */
  rowWriteMasks: RowWriteMasks | null;
  /**
   * The shape of the grants behind the masks: `true` when at least one read (write) grant on the model names
   * no fields, so the principal reads (writes) every field its audience may see rather than a chosen list.
   * Read through `hasUnrestrictedGrant` (permissions/unrestrictedGrant.ts); absent on denied policies.
   */
  unrestrictedFields?: { read: boolean; write: boolean };
};

export type PolicyRequest = {
  action: ModelAction;
  modelId: string;
};

/**
 * Where a permission lookup reads its durable version checks (and any reload): the open transaction when
 * the caller is inside one, so the lookup never waits for a second pooled connection while it holds one
 * (an exhausted pool would then wait forever). Omitted: the pool.
 */
export type PermissionExecutor = Database;

/**
 * Durable versions a request already read (`repositories/requestState.ts`, once per request, before any
 * transaction). A lookup given one compares its cache against it instead of reading it again, and still
 * reloads when its cache is older; a change made after the read applies from the next request. Omitted: the
 * lookup reads the version itself (jobs, the worker, the CLI).
 */
export type KnownVersions = { schemaVersion?: number; permissionsVersion?: number };

export type PermissionEvaluator = {
  evaluate: (principal: Principal, request: PolicyRequest, executor?: PermissionExecutor) => Promise<Policy>;
  canPerform: (principal: Principal, action: GlobalAction, executor?: PermissionExecutor) => Promise<boolean>;
  /**
   * `canPerform` for the request's site: an action in `SITE_GRANTABLE_ACTIONS` also counts the roles that
   * apply on `siteId` when the principal acts on that site (an admin narrowed to it, a site token of it, a
   * network token). Any other action is `canPerform`.
   */
  canPerformOnSite: (
    principal: Principal,
    action: GlobalAction,
    siteId: string,
    executor?: PermissionExecutor,
  ) => Promise<boolean>;
  /**
   * The same evaluator, checking its caches against versions the request already read instead of reading
   * them on every call. Absent on evaluators without durable caches (fixed test evaluators, wrappers).
   */
  atVersions?: (versions: KnownVersions) => PermissionEvaluator;
};

const EMPTY_MASK: FieldMask = { mode: 'only', fieldIds: [], componentFields: 'public' };

export const DENIED_POLICY: Policy = Object.freeze({
  allowed: false,
  rowFilter: null,
  readMask: EMPTY_MASK,
  rowReadMasks: null,
  writeMask: EMPTY_MASK,
  rowWriteMasks: null,
});
