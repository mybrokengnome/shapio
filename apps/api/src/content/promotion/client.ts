import type { Readable } from 'node:stream';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import {
  PROMOTION_ERROR_TEXT_LIMIT,
  PROMOTION_ERRORS,
  PROMOTION_TRANSFER_DEADLINE_MS,
} from '../../constants/promotion.js';
import { SITE_KEY_PATTERN } from '../../constants/sites.js';
import { SHAPIO_VERSION } from '../../constants/version.js';
import { AppError } from '../../helpers/appError.js';
import { OutboundBlockedError, type OutboundPolicy } from '../../publishing/outbound/ssrf.js';
import {
  openOutboundStream,
  OutboundDeadlineError,
  OutboundTooLargeError,
  readBody,
  type OutboundStream,
} from '../../publishing/outbound/stream.js';
import { PromotedFromSchema } from './format.js';

/**
 * The pulling side's client for an upstream's export endpoints (plan promotion §4.1): GETs only, every one
 * through `openOutboundStream` (pinned address, no redirects, byte caps, abort), authenticated with the
 * environment's read token and naming the upstream workspace. It never sends a schema version header: the
 * export endpoints answer from the upstream's own history, and this instance's versions mean nothing there.
 * Answers are checked against their schemas before use; error text from the upstream is kept as plain text,
 * cut at `PROMOTION_ERROR_TEXT_LIMIT` characters.
 */
export type UpstreamConnection = {
  /** The upstream's public URL (its base path included). */
  url: string;
  siteKey: string;
  token: string;
  policy: OutboundPolicy;
  /** The largest bundle this instance reads (PROMOTION_MAX_BUNDLE_BYTES). */
  maxBundleBytes: number;
  signal?: AbortSignal;
};

export const EXPORT_PATH = '/api/admin/promotion-export';
const REQUEST_TIMEOUT_MS = 30_000;
/** The whole of one JSON answer (capabilities, the list of sets). */
const JSON_DEADLINE_MS = 60_000;
const JSON_MAX_BYTES = 4 * 1024 * 1024;
const ERROR_BODY_MAX_BYTES = 64 * 1024;

/**
 * The upstream's version and workspace key are shown (in the version and workspace checks), so they must look
 * like a version and a key: free text there could carry anything the upstream wants shown (security review L1).
 */
export const UpstreamCapabilitiesSchema = Type.Object({
  shapioVersion: Type.String({ pattern: '^\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}(-[0-9A-Za-z.-]{1,32})?$' }),
  workspace: Type.Object({
    key: Type.String({ pattern: SITE_KEY_PATTERN }),
    name: Type.String({ maxLength: 500 }),
  }),
  schemaVersion: Type.String({ maxLength: 128 }),
  snapshot: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  exportOnly: Type.Boolean(),
});
export type UpstreamCapabilities = Static<typeof UpstreamCapabilitiesSchema>;

export const UpstreamChangeSetSchema = Type.Object({
  id: Type.String({ format: 'uuid' }),
  title: Type.String({ maxLength: 500 }),
  shippedAt: Type.String({ maxLength: 64 }),
  shippedSeq: Type.Integer({ minimum: 1 }),
  counts: Type.Object({ entries: Type.Integer({ minimum: 0 }), schema: Type.Integer({ minimum: 0 }) }),
  promotedFrom: Type.Union([PromotedFromSchema, Type.Null()]),
});
export type UpstreamChangeSet = Static<typeof UpstreamChangeSetSchema>;

const UpstreamChangeSetPageSchema = Type.Object({
  items: Type.Array(UpstreamChangeSetSchema, { maxItems: 100 }),
  nextCursor: Type.Union([Type.String({ maxLength: 1024 }), Type.Null()]),
});
export type UpstreamChangeSetPage = Static<typeof UpstreamChangeSetPageSchema>;

/** Plain text of at most `PROMOTION_ERROR_TEXT_LIMIT` characters: control characters become spaces. */
export const plainErrorText = (text: string): string => {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim();
  return plain.length > PROMOTION_ERROR_TEXT_LIMIT
    ? `${plain.slice(0, PROMOTION_ERROR_TEXT_LIMIT - 1)}…`
    : plain;
};

const upstreamFailed = (message: string, details: Record<string, unknown> = {}) =>
  new AppError(502, PROMOTION_ERRORS.upstreamFailed, plainErrorText(message), details);

/** The `code` of Shapio's error shape, `{ error: { code } }`, or undefined. The upstream's message is never read. */
const errorCodeOf = (body: Buffer): string | undefined => {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === 'string' ? parsed.error.code : undefined;
  } catch {
    return undefined;
  }
};

/**
 * What this instance says about an upstream's refusal (security review L1): its own fixed text for each kind of
 * Shapio error it knows, never text the upstream sent, which may be anything (an internal service's error page,
 * a secret). `check` names the environment test check the answer fails.
 */
type KnownRefusal = { status: number; code: string; message: string; check?: 'workspace' | 'version' };

const REFUSAL_TOKEN: KnownRefusal = {
  status: 502,
  code: PROMOTION_ERRORS.upstreamFailed,
  message: 'The upstream refused the read token: it is invalid, expired or revoked.',
};
const REFUSAL_FORBIDDEN: KnownRefusal = {
  status: 502,
  code: PROMOTION_ERRORS.upstreamFailed,
  message:
    'The upstream refused the read token for this workspace: it needs a role with changes.export on the upstream workspace.',
  check: 'workspace',
};
const REFUSAL_NOT_FOUND: KnownRefusal = {
  status: 502,
  code: PROMOTION_ERRORS.upstreamFailed,
  message: 'The upstream has no such shipped change set or media file.',
};

const KNOWN_REFUSALS: Readonly<Record<string, KnownRefusal>> = {
  UNAUTHENTICATED: REFUSAL_TOKEN,
  INVALID_TOKEN: REFUSAL_TOKEN,
  FORBIDDEN: REFUSAL_FORBIDDEN,
  SITE_FORBIDDEN: REFUSAL_FORBIDDEN,
  SITE_MISMATCH: REFUSAL_FORBIDDEN,
  SITE_NOT_FOUND: {
    status: 502,
    code: PROMOTION_ERRORS.upstreamFailed,
    message: 'The upstream has no workspace with this key.',
    check: 'workspace',
  },
  NOT_FOUND: REFUSAL_NOT_FOUND,
  CHANGE_SET_NOT_FOUND: REFUSAL_NOT_FOUND,
  [PROMOTION_ERRORS.notExportable]: {
    status: 409,
    code: PROMOTION_ERRORS.notExportable,
    message:
      'The upstream cannot export this change set: it has no snapshot, or its schema history from before 0.9.0 is missing.',
  },
  [PROMOTION_ERRORS.versionMismatch]: {
    status: 409,
    code: PROMOTION_ERRORS.versionMismatch,
    message: 'The upstream refused: it runs another Shapio version than this instance.',
    check: 'version',
  },
  [PROMOTION_ERRORS.tooLarge]: {
    status: 413,
    code: PROMOTION_ERRORS.tooLarge,
    message: 'The upstream refused: the change set is larger than it exports.',
  },
};

/** The same kinds by HTTP status, for an upstream that answered without Shapio's error shape. */
const REFUSALS_BY_STATUS: Readonly<Record<number, KnownRefusal>> = {
  401: REFUSAL_TOKEN,
  403: REFUSAL_FORBIDDEN,
  404: REFUSAL_NOT_FOUND,
};

/** The error for a non-2xx answer: a known kind with this instance's own text, else the status alone. */
const answerError = async (response: OutboundStream): Promise<AppError> => {
  const status = response.status;
  if (status === 429) {
    response.body.resume();
    return rateLimited(response);
  }
  const body = await readBody(response.body).catch(() => Buffer.alloc(0));
  const code = errorCodeOf(body.subarray(0, ERROR_BODY_MAX_BYTES));
  const known = (code === undefined ? undefined : KNOWN_REFUSALS[code]) ?? REFUSALS_BY_STATUS[status];
  if (known) {
    return new AppError(known.status, known.code, known.message, {
      status,
      ...(code !== undefined && KNOWN_REFUSALS[code] ? { upstreamCode: code } : {}),
      ...(known.check ? { check: known.check } : {}),
    });
  }
  if (status >= 300 && status < 400) {
    return upstreamFailed(
      `The upstream answered with a redirect (status ${status}); redirects are not followed, so use the upstream URL itself.`,
      { status },
    );
  }
  return upstreamFailed(`The upstream answered with an error (status ${status})`, { status });
};

/** Seconds to wait from a `retry-after` header (60 when absent or unreadable, at most an hour). */
const retryAfterOf = (response: OutboundStream) => {
  const seconds = Number(response.headers['retry-after']);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds), 3600) : 60;
};

/**
 * 429 from the upstream: a passing state, answered as 429 `PROMOTION_UPSTREAM_BUSY` with when to try again
 * (`details.retryAfter`, seconds: the upstream's `retry-after`, else 60).
 */
const rateLimited = (response: OutboundStream) => {
  const retryAfter = retryAfterOf(response);
  return new AppError(
    429,
    PROMOTION_ERRORS.upstreamBusy,
    `The upstream is rate limiting this instance; try again in ${retryAfter} seconds`,
    { status: 429, retryAfter },
  );
};

/** Whether an error is the upstream's rate limit, and the seconds to wait. */
export const upstreamRetryAfter = (error: unknown): number | undefined => {
  const details =
    error instanceof AppError
      ? (error.details as { status?: unknown; retryAfter?: unknown } | undefined)
      : undefined;
  return details?.status === 429 && typeof details.retryAfter === 'number' ? details.retryAfter : undefined;
};

/** A failure to reach the upstream, as an error the caller can show. */
const transportError = (error: unknown): Error => {
  if (error instanceof AppError) {
    return error;
  }
  if (error instanceof OutboundTooLargeError) {
    return new AppError(
      413,
      PROMOTION_ERRORS.tooLarge,
      `The upstream's answer is larger than ${error.limit} bytes`,
      {
        limit: error.limit,
      },
    );
  }
  if (error instanceof OutboundDeadlineError) {
    return upstreamFailed(`The upstream took too long: ${error.message}`);
  }
  if (error instanceof OutboundBlockedError) {
    return new AppError(
      400,
      error.message.startsWith('Use https') ? PROMOTION_ERRORS.insecureUrl : 'DESTINATION_NOT_ALLOWED',
      error.message,
    );
  }
  return upstreamFailed(
    `Could not reach the upstream: ${error instanceof Error ? error.message : String(error)}`,
  );
};

const urlOf = (connection: UpstreamConnection, path: string) =>
  `${connection.url.replace(/\/+$/, '')}${EXPORT_PATH}${path}`;

/** Opens one GET and returns the response when it is 2xx; anything else is thrown as `answerError`. */
const open = async (
  connection: UpstreamConnection,
  path: string,
  maxBytes: number,
  deadlineMs: number,
): Promise<OutboundStream> => {
  let response: OutboundStream;
  try {
    response = await openOutboundStream({
      url: urlOf(connection, path),
      headers: {
        authorization: `Bearer ${connection.token}`,
        'shapio-workspace': connection.siteKey,
        accept: 'application/json, application/x-ndjson, */*',
      },
      policy: connection.policy,
      timeoutMs: REQUEST_TIMEOUT_MS,
      deadlineMs,
      maxBytes,
      insecureHttpPrivateOnly: true,
      ...(connection.signal ? { signal: connection.signal } : {}),
    });
  } catch (error) {
    throw transportError(error);
  }
  if (response.status < 200 || response.status >= 300) {
    throw await answerError(response);
  }
  return response;
};

const checked = <S extends TSchema>(schema: S, value: unknown, what: string): Static<S> => {
  const [error] = Value.Errors(schema, value);
  if (error) {
    throw upstreamFailed(
      `The upstream's ${what} is not what Shapio sends: ${error.instancePath} ${error.message}`,
    );
  }
  return value as Static<S>;
};

const getJson = async <S extends TSchema>(
  connection: UpstreamConnection,
  path: string,
  schema: S,
  what: string,
): Promise<Static<S>> => {
  const response = await open(connection, path, JSON_MAX_BYTES, JSON_DEADLINE_MS);
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readBody(response.body)).toString('utf8'));
  } catch (error) {
    throw error instanceof SyntaxError
      ? upstreamFailed(`The upstream's ${what} is not JSON`)
      : transportError(error);
  }
  return checked(schema, parsed, what);
};

export const fetchCapabilities = (connection: UpstreamConnection) =>
  getJson(connection, '/capabilities', UpstreamCapabilitiesSchema, 'capabilities');

export const fetchShippedSets = (connection: UpstreamConnection, cursor: string | undefined) =>
  getJson(
    connection,
    `/change-sets${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
    UpstreamChangeSetPageSchema,
    'list of shipped change sets',
  );

/** The bundle of one shipped set, streamed (at most `connection.maxBundleBytes`). */
export const openBundle = async (connection: UpstreamConnection, changeSetId: string): Promise<Readable> =>
  (
    await open(
      connection,
      `/change-sets/${encodeURIComponent(changeSetId)}/bundle`,
      connection.maxBundleBytes,
      PROMOTION_TRANSFER_DEADLINE_MS,
    )
  ).body;

/** The header the upstream sends a media file's SHA-256 (hex) in. */
export const PROMOTION_SHA256_HEADER = 'shapio-content-sha256';

/**
 * One media file the set's bundle references, streamed (at most `maxBytes`). When the upstream names the file's
 * checksum it must be the one the bundle has (the writer verifies the bytes against the bundle as they land).
 */
export const openMediaFile = async (
  connection: UpstreamConnection,
  changeSetId: string,
  asset: { id: string; sha256: string },
  maxBytes: number,
): Promise<Readable> => {
  const response = await open(
    connection,
    `/change-sets/${encodeURIComponent(changeSetId)}/media/${encodeURIComponent(asset.id)}`,
    maxBytes,
    PROMOTION_TRANSFER_DEADLINE_MS,
  );
  const named = response.headers[PROMOTION_SHA256_HEADER];
  if (typeof named === 'string' && named.toLowerCase() !== asset.sha256) {
    response.body.destroy();
    throw upstreamFailed(`The upstream's file for asset ${asset.id} is not the one its bundle names`);
  }
  return response.body;
};

/** A stream error while reading a body, as the error the caller shows (a cap, a dropped connection). */
export const readError = transportError;

const minorOf = (version: string) => /^(\d+)\.(\d+)\./.exec(version)?.slice(1, 3).join('.');

/**
 * Both instances must run the same major.minor version: the bundle format, the hashes and the schema rules
 * are only promised to match within one.
 */
export const assertSameVersion = (upstreamVersion: string, localVersion: string = SHAPIO_VERSION): void => {
  const upstream = minorOf(upstreamVersion);
  const local = minorOf(localVersion);
  if (upstream === undefined || upstream !== local) {
    throw new AppError(
      409,
      PROMOTION_ERRORS.versionMismatch,
      `The upstream runs Shapio ${plainErrorText(upstreamVersion).slice(0, 64)}; this instance runs ` +
        `${localVersion}. Both must run the same ${local ?? localVersion}.x version to pull.`,
      { upstreamVersion: plainErrorText(upstreamVersion).slice(0, 64), localVersion },
    );
  }
};
