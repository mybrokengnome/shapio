import { PROMOTION_ERRORS } from '../constants/promotion.js';
import {
  fetchShippedSets,
  type UpstreamCapabilities,
  type UpstreamChangeSet,
  type UpstreamConnection,
} from '../content/promotion/client.js';
import { normalizeUpstreamUrl, promotionKeyOf } from '../content/promotion/hash.js';
import { checkUpstream } from '../content/promotion/pull.js';
import { isUniqueViolation } from '../db/sql/errors.js';
import { AppError } from '../helpers/appError.js';
import {
  isRestrictedAddress,
  OutboundBlockedError,
  parseDestination,
  resolveDestination,
} from '../publishing/outbound/ssrf.js';
import { adminIdOf } from '../publishing/principals.js';
import { outboundPolicy, type PublishingRuntime } from '../publishing/runtime.js';
import { decryptIfReadable } from '../publishing/secretBox.js';
import {
  envRefsOf,
  isUpstreamTokenEnv,
  parseEnvReference,
  secretEnvMissing,
  upstreamTokenEnvNotAllowed,
  upstreamTokenEnvUnbound,
  upstreamUrlEnvOf,
  upstreamWorkspaceEnvOf,
} from '../publishing/secretRefs.js';
import * as environmentsRepository from '../repositories/environments.js';
import type { EnvironmentRow } from '../repositories/environments.js';
import * as promotionPullRepository from '../repositories/promotionPull.js';
import * as promotionsRepository from '../repositories/promotions.js';
import type { SiteActorContext, SiteRef } from './actorContext.js';
import { recordAudit } from './audit.js';

/**
 * Environments (plan promotion §4.2): the upstream instances a workspace pulls change sets from. The read
 * token is write-only, as deployment connection secrets are: stored encrypted (`secretBox`) or as a
 * `${ENV:NAME}` reference, reported as set or not, never returned, logged or put in a job payload. The URL
 * must be https; plain http only to a private address the operator's allowlist and the row's opt-in allow.
 * This instance itself is refused (`ENVIRONMENT_IS_SELF`), and so is another workspace of it
 * (`ENVIRONMENT_SAME_INSTANCE`: entry IDs are unique per instance, so such a pull could only conflict).
 */
export type EnvironmentView = {
  id: string;
  name: string;
  position: number;
  url: string;
  upstreamSiteKey: string;
  hasSecret: boolean;
  /** The token is read from this environment variable (`${ENV:NAME}`), never stored. */
  secretEnvRef: string | null;
  /**
   * The token cannot be used now: a stored one cannot be decrypted (SESSION_SECRET changed), or the server
   * variable an env reference names is unset or not bound to this URL (SHAPIO_UPSTREAM_URL_<NAME>).
   */
  secretUnreadable: boolean;
  allowPrivateNetwork: boolean;
  enabled: boolean;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  version: number;
};

export type EnvironmentInput = {
  name: string;
  url: string;
  upstreamSiteKey: string;
  /** The read token, or `${ENV:NAME}`. Empty on update: keep the stored one. */
  token: string;
  allowPrivateNetwork?: boolean;
  enabled?: boolean;
  position?: number;
};

const TOKEN = 'token';

const notFound = (id: string) => new AppError(404, 'ENVIRONMENT_NOT_FOUND', `No environment ${id}`, { id });

const invalid = (message: string, field: string) =>
  new AppError(400, 'INVALID_ENVIRONMENT', message, { field });

/**
 * Whether a token read from a server variable can be used now: the variable is set and bound to the row's URL
 * and workspace.
 * The secret box plays no part (a changed SESSION_SECRET leaves an env reference readable).
 */
const envTokenReadable = (runtime: PublishingRuntime, variable: string, binding: TokenBinding): boolean => {
  const value = runtime.env[variable];
  if (!isUpstreamTokenEnv(variable) || value === undefined || value === '') {
    return false;
  }
  try {
    assertTokenBound(runtime, variable, binding);
    return true;
  } catch {
    return false;
  }
};

const toView = (runtime: PublishingRuntime, site: SiteRef, row: EnvironmentRow): EnvironmentView => {
  const literal = decryptIfReadable(runtime.secrets, row.secrets_encrypted);
  const stored = literal === undefined ? undefined : (JSON.parse(literal) as Record<string, unknown>)[TOKEN];
  const envRef = envRefsOf(row.secret_env_refs)[TOKEN] ?? null;
  const unreadable =
    envRef === null
      ? literal === undefined
      : !envTokenReadable(runtime, envRef, { url: row.url, siteKey: site.key });
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    url: row.url,
    upstreamSiteKey: row.upstream_site_key,
    hasSecret: envRef !== null || (typeof stored === 'string' && stored !== ''),
    secretEnvRef: envRef,
    secretUnreadable: unreadable,
    allowPrivateNetwork: row.allow_private_network,
    enabled: row.enabled,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
};

/** The workspace's environment; another workspace's is not found. */
export const findEnvironment = async (runtime: PublishingRuntime, site: SiteRef, id: string) => {
  const row = await environmentsRepository.findOnSite(site.id, id, runtime.db);
  if (!row) {
    throw notFound(id);
  }
  return row;
};

export const listEnvironments = async (runtime: PublishingRuntime, site: SiteRef) =>
  (await environmentsRepository.list(site.id, runtime.db)).map((row) => toView(runtime, site, row));

export const getEnvironment = async (runtime: PublishingRuntime, site: SiteRef, id: string) =>
  toView(runtime, site, await findEnvironment(runtime, site, id));

const insecure = () =>
  new AppError(
    400,
    PROMOTION_ERRORS.insecureUrl,
    'Use https. Plain http is allowed only to a private address listed in OUTBOUND_PRIVATE_NETWORK_ALLOWLIST, ' +
      'with "Allow private network" on.',
    { field: 'url' },
  );

/** A URL as environments store it (normalized), or undefined when it is not an http(s) URL without credentials. */
const normalizedUrlOf = (value: string): string | undefined => {
  try {
    return normalizeUpstreamUrl(parseDestination(value.trim()).toString());
  } catch {
    return undefined;
  }
};

/** Where a token is about to be used: the environment's stored URL and the key of its workspace here. */
type TokenBinding = { url: string; siteKey: string };

/**
 * A token variable may only be sent to the URL the operator bound it to (`SHAPIO_UPSTREAM_URL_<NAME>`, security
 * review N1), by the workspace the operator bound it to (`SHAPIO_UPSTREAM_WORKSPACE_<NAME>`, review M1). Checked
 * when an environment is saved, tested and used; one answer whichever part fails.
 */
const assertTokenBound = (runtime: PublishingRuntime, variable: string, binding: TokenBinding) => {
  const boundUrl = runtime.env[upstreamUrlEnvOf(variable)];
  const boundSite = runtime.env[upstreamWorkspaceEnvOf(variable)]?.trim();
  if (
    boundUrl === undefined ||
    normalizedUrlOf(boundUrl) !== binding.url ||
    !boundSite ||
    boundSite !== binding.siteKey
  ) {
    throw upstreamTokenEnvUnbound(variable);
  }
};

/**
 * The URL as stored (normalized), checked: http(s) without credentials, not this instance, https unless it
 * resolves to an allowed private address. Every request checks the address again when it is sent.
 */
export const checkEnvironmentUrl = async (
  runtime: PublishingRuntime,
  site: SiteRef,
  input: { url: string; upstreamSiteKey: string; allowPrivateNetwork: boolean },
): Promise<string> => {
  let url: URL;
  try {
    url = parseDestination(input.url.trim());
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : 'The URL is not valid', 'url');
  }
  const normalized = normalizeUpstreamUrl(url.toString());
  if (normalized === normalizeUpstreamUrl(runtime.urls.publicUrl)) {
    throw input.upstreamSiteKey === site.key
      ? new AppError(
          400,
          PROMOTION_ERRORS.environmentIsSelf,
          'This is this workspace itself; pull from another instance',
          { field: 'url' },
        )
      : new AppError(
          400,
          PROMOTION_ERRORS.sameInstance,
          'This is another workspace of this instance; change sets are pulled between instances only',
          { field: 'url' },
        );
  }
  try {
    const pinned = await resolveDestination(url, outboundPolicy(runtime, input.allowPrivateNetwork));
    if (url.protocol === 'http:' && !isRestrictedAddress(pinned.address)) {
      throw insecure();
    }
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    // http needs a resolvable private address now; https may be saved while DNS is down (checked on use).
    if (url.protocol === 'http:') {
      throw insecure();
    }
    if (error instanceof OutboundBlockedError && !error.message.startsWith('Could not resolve')) {
      throw new AppError(400, 'DESTINATION_NOT_ALLOWED', error.message, { field: 'url' });
    }
  }
  return normalized;
};

/** The stored token (`literal`) and reference (`refs`) after an input; empty input keeps what is stored. */
type StoredToken = { literal: Record<string, string>; refs: Record<string, string> };

const mergeToken = (
  runtime: PublishingRuntime,
  current: EnvironmentRow | undefined,
  token: string,
  binding: TokenBinding,
): StoredToken | undefined => {
  const value = token.trim();
  const variable = value ? parseEnvReference(value) : undefined;
  if (variable && !isUpstreamTokenEnv(variable)) {
    throw upstreamTokenEnvNotAllowed(variable);
  }
  if (variable) {
    assertTokenBound(runtime, variable, binding);
    return { literal: {}, refs: { [TOKEN]: variable } };
  }
  if (value) {
    return { literal: { [TOKEN]: value }, refs: {} };
  }
  if (!current) {
    throw invalid('The read token is required', 'token');
  }
  return undefined;
};

const nameTaken = () =>
  new AppError(409, 'ENVIRONMENT_NAME_TAKEN', 'Another environment of this workspace has this name');

export const createEnvironment = async (
  runtime: PublishingRuntime,
  context: SiteActorContext,
  input: EnvironmentInput,
): Promise<EnvironmentView> => {
  const allowPrivateNetwork = input.allowPrivateNetwork ?? false;
  const url = await checkEnvironmentUrl(runtime, context.site, { ...input, allowPrivateNetwork });
  const secrets = mergeToken(runtime, undefined, input.token, {
    url,
    siteKey: context.site.key,
  }) as StoredToken;
  const row = await runtime.db
    .transaction()
    .execute(async (trx) => {
      const inserted = await environmentsRepository.insert(
        {
          site_id: context.site.id,
          name: input.name.trim(),
          position: input.position ?? 0,
          url,
          upstream_site_key: input.upstreamSiteKey.trim(),
          secrets_encrypted: runtime.secrets.encryptJson(secrets.literal),
          secret_env_refs: JSON.stringify(secrets.refs),
          allow_private_network: allowPrivateNetwork,
          enabled: input.enabled ?? true,
          created_by: adminIdOf(context.actor),
        },
        trx,
      );
      await recordAudit(trx, {
        ...context,
        action: 'environment.create',
        target: { type: 'environment', id: inserted.id },
        metadata: { name: inserted.name, url, upstreamSiteKey: inserted.upstream_site_key },
      });
      return inserted;
    })
    .catch((error: unknown) => {
      throw isUniqueViolation(error) ? nameTaken() : error;
    });
  return toView(runtime, context.site, row);
};

export const updateEnvironment = async (
  runtime: PublishingRuntime,
  context: SiteActorContext,
  id: string,
  input: Partial<EnvironmentInput> & { expectedVersion: number },
): Promise<EnvironmentView> => {
  const current = await findEnvironment(runtime, context.site, id);
  const allowPrivateNetwork = input.allowPrivateNetwork ?? current.allow_private_network;
  const upstreamSiteKey = input.upstreamSiteKey?.trim() ?? current.upstream_site_key;
  const url = await checkEnvironmentUrl(runtime, context.site, {
    url: input.url ?? current.url,
    upstreamSiteKey,
    allowPrivateNetwork,
  });
  // A token goes only where it was entered for: a new address needs a new token, and the old one is dropped.
  const moved = url !== current.url || upstreamSiteKey !== current.upstream_site_key;
  if (moved && !input.token?.trim()) {
    throw invalid(
      'Enter the read token again: the environment now points at another upstream, and its token is not sent there',
      'token',
    );
  }
  const binding = { url, siteKey: context.site.key };
  const secrets = input.token !== undefined ? mergeToken(runtime, current, input.token, binding) : undefined;
  // A stored reference that stays must still be bound to the URL and workspace (the operator may change them).
  const keptRef = secrets === undefined ? envRefsOf(current.secret_env_refs)[TOKEN] : undefined;
  if (keptRef !== undefined && isUpstreamTokenEnv(keptRef)) {
    assertTokenBound(runtime, keptRef, binding);
  }
  const row = await runtime.db
    .transaction()
    .execute(async (trx) => {
      const updated = await environmentsRepository.update(
        context.site.id,
        id,
        {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
          url,
          upstream_site_key: upstreamSiteKey,
          ...(secrets
            ? {
                secrets_encrypted: runtime.secrets.encryptJson(secrets.literal),
                secret_env_refs: JSON.stringify(secrets.refs),
              }
            : {}),
          allow_private_network: allowPrivateNetwork,
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        },
        input.expectedVersion,
        new Date(),
        trx,
      );
      if (!updated) {
        throw new AppError(
          409,
          'VERSION_CONFLICT',
          'The environment changed since you loaded it. Reload and try again.',
        );
      }
      await recordAudit(trx, {
        ...context,
        action: 'environment.update',
        target: { type: 'environment', id },
        metadata: {
          changes: Object.keys(input).filter((key) => key !== 'expectedVersion' && key !== 'token'),
          tokenReplaced: secrets !== undefined,
        },
      });
      return updated;
    })
    .catch((error: unknown) => {
      throw isUniqueViolation(error) ? nameTaken() : error;
    });
  return toView(runtime, context.site, row);
};

export const deleteEnvironment = async (
  runtime: PublishingRuntime,
  context: SiteActorContext,
  id: string,
) => {
  await runtime.db.transaction().execute(async (trx) => {
    const row = await environmentsRepository.lockOnSite(context.site.id, id, trx);
    if (!row) {
      throw notFound(id);
    }
    if (await promotionsRepository.hasActiveForEnvironment(id, trx)) {
      throw new AppError(
        409,
        'ENVIRONMENT_IN_USE',
        'A pull from this environment is still running; wait for it or cancel it',
      );
    }
    await environmentsRepository.deleteOnSite(context.site.id, id, trx);
    await recordAudit(trx, {
      ...context,
      action: 'environment.delete',
      target: { type: 'environment', id },
      metadata: { name: row.name },
    });
  });
};

/**
 * The read token: stored, or from its `SHAPIO_UPSTREAM_TOKEN_<NAME>` variable when `SHAPIO_UPSTREAM_URL_<NAME>`
 * and `SHAPIO_UPSTREAM_WORKSPACE_<NAME>` bind it to this environment's URL and workspace (else it is refused).
 */
const tokenOf = (runtime: PublishingRuntime, site: SiteRef, row: EnvironmentRow): string | undefined => {
  const variable = envRefsOf(row.secret_env_refs)[TOKEN];
  if (variable !== undefined) {
    if (!isUpstreamTokenEnv(variable)) {
      throw upstreamTokenEnvNotAllowed(variable);
    }
    assertTokenBound(runtime, variable, { url: row.url, siteKey: site.key });
    const value = runtime.env[variable];
    if (value === undefined || value === '') {
      throw secretEnvMissing(TOKEN, variable);
    }
    return value;
  }
  const literal = decryptIfReadable(runtime.secrets, row.secrets_encrypted);
  const stored = literal === undefined ? undefined : (JSON.parse(literal) as Record<string, unknown>)[TOKEN];
  return typeof stored === 'string' && stored !== '' ? stored : undefined;
};

/** The connection a request or job reads the upstream through; throws when the token cannot be read. */
export const upstreamConnectionOf = (
  runtime: PublishingRuntime,
  site: SiteRef,
  row: EnvironmentRow,
  signal?: AbortSignal,
): UpstreamConnection => {
  const token = tokenOf(runtime, site, row);
  if (!token) {
    throw new AppError(
      409,
      'ENVIRONMENT_TOKEN_MISSING',
      'The read token of this environment cannot be read (the signing secret changed?). Enter it again.',
    );
  }
  return {
    url: row.url,
    siteKey: row.upstream_site_key,
    token,
    policy: outboundPolicy(runtime, row.allow_private_network),
    maxBundleBytes: runtime.config.promotionMaxBundleBytes,
    ...(signal ? { signal } : {}),
  };
};

/** An environment usable for reads now: enabled, with a readable token. */
export const connectionFor = async (runtime: PublishingRuntime, site: SiteRef, id: string) => {
  const row = await findEnvironment(runtime, site, id);
  if (!row.enabled) {
    throw new AppError(
      409,
      PROMOTION_ERRORS.environmentDisabled,
      `The environment "${row.name}" is turned off`,
    );
  }
  return { row, connection: upstreamConnectionOf(runtime, site, row) };
};

export type EnvironmentCheck = {
  name: 'reach' | 'version' | 'workspace' | 'exportOnly';
  ok: boolean;
  /** `warning`: the pull works, but something should change (a token that can do more than export). */
  level: 'error' | 'warning';
  code: string | null;
  message: string;
};

export type EnvironmentTestResult = {
  ok: boolean;
  checks: EnvironmentCheck[];
  upstream: UpstreamCapabilities | null;
};

const failedCheck = (error: unknown): EnvironmentCheck => {
  const code = error instanceof AppError ? error.code : null;
  const check =
    error instanceof AppError ? (error.details as { check?: unknown } | undefined)?.check : undefined;
  const name =
    code === PROMOTION_ERRORS.versionMismatch || check === 'version'
      ? 'version'
      : check === 'workspace'
        ? 'workspace'
        : 'reach';
  return {
    name,
    ok: false,
    level: 'error',
    code,
    message: error instanceof Error ? error.message : String(error),
  };
};

/** `POST /:id/test`: the upstream's capabilities and the checks a pull would make, without pulling. */
export const testEnvironment = async (
  runtime: PublishingRuntime,
  site: SiteRef,
  id: string,
): Promise<EnvironmentTestResult> => {
  const row = await findEnvironment(runtime, site, id);
  try {
    const upstream = await checkUpstream(upstreamConnectionOf(runtime, site, row));
    const checks: EnvironmentCheck[] = [
      { name: 'reach', ok: true, level: 'error', code: null, message: 'The upstream answered' },
      {
        name: 'version',
        ok: true,
        level: 'error',
        code: null,
        message: `The upstream runs Shapio ${upstream.shapioVersion}`,
      },
      {
        name: 'workspace',
        ok: true,
        level: 'error',
        code: null,
        message: `The token reads the workspace "${upstream.workspace.key}"`,
      },
      upstream.exportOnly
        ? {
            name: 'exportOnly',
            ok: true,
            level: 'warning',
            code: null,
            message: 'The token can only export shipped change sets',
          }
        : {
            name: 'exportOnly',
            ok: false,
            level: 'warning',
            code: null,
            message:
              'The token can do more than export shipped change sets: use an admin token bound to the upstream ' +
              'workspace, with a role that holds only changes.export',
          },
    ];
    return { ok: true, checks, upstream };
  } catch (error) {
    return { ok: false, checks: [failedCheck(error)], upstream: null };
  }
};

export type IncomingChangeSet = UpstreamChangeSet & {
  /** A set here holds this upstream set (open, shipped or failed): its ID and status. */
  pulled: { changeSetId: string; status: string } | null;
};

/** `GET /:id/incoming`: the upstream's shipped sets, each marked when this workspace already pulled it. */
export const listIncoming = async (
  runtime: PublishingRuntime,
  site: SiteRef,
  id: string,
  cursor: string | undefined,
): Promise<{ items: IncomingChangeSet[]; nextCursor: string | null }> => {
  const { row, connection } = await connectionFor(runtime, site, id);
  const page = await fetchShippedSets(connection, cursor);
  const keyOf = (set: UpstreamChangeSet) =>
    promotionKeyOf({ url: row.url, siteKey: row.upstream_site_key, changeSetId: set.id });
  const holders = new Map(
    (await promotionPullRepository.findSetsByPromotionKeys(site.id, page.items.map(keyOf), runtime.db)).map(
      (set) => [set.promotion_key, set],
    ),
  );
  return {
    items: page.items.map((set) => {
      const holder = holders.get(keyOf(set));
      return { ...set, pulled: holder ? { changeSetId: holder.id, status: holder.status } : null };
    }),
    nextCursor: page.nextCursor,
  };
};
