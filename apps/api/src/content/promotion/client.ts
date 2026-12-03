import type { Readable } from 'node:stream';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import {
  PROMOTION_ERROR_TEXT_LIMIT,
  PROMOTION_ERRORS,
  PROMOTION_TRANSFER_DEADLINE_MS,
} from '../../constants/promotion.js';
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

export const UpstreamCapabilitiesSchema = Type.Object({
  shapioVersion: Type.String({ minLength: 1, maxLength: 64 }),
  workspace: Type.Object({
    key: Type.String({ minLength: 1, maxLength: 64 }),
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

/**
 * Shapio's error shape, `{ error: { code, message } }`, or nothing. Any other body is never shown: with a
 * private-network allowlist the URL may name an internal service, whose error pages must not reach the caller.
 */
const errorOf = (body: Buffer): { code?: string; message?: string } => {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { error?: { code?: unknown; message?: unknown } };
    const { code, message } = parsed.error ?? {};
    if (typeof message === 'string' && typeof code === 'string') {
      return { code, message };
    }
  } catch {
    // Not JSON: not shown.
  }
  return {};
};

/** The error for a non-2xx answer: an unexportable set keeps its code, everything else is the upstream's failure. */
const answerError = async (response: OutboundStream): Promise<AppError> => {
  const body = await readBody(response.body).catch(() => Buffer.alloc(0));
  const { code, message } = errorOf(body.subarray(0, ERROR_BODY_MAX_BYTES));
  if (code === PROMOTION_ERRORS.notExportable && message !== undefined) {
    return new AppError(409, code, plainErrorText(message));
  }
  const status = response.status;
  if (status === 429) {
    return rateLimited(response);
  }
  const hint =
    status === 401 || status === 403
      ? 'The upstream refused the read token (it needs a role with changes.export on the upstream workspace).'
      : status >= 300 && status < 400
        ? 'Redirects are not followed; use the upstream URL itself.'
        : '';
  const said = message === undefined ? '' : `: ${message}`;
  return upstreamFailed(`The upstream answered HTTP ${status}${hint ? `. ${hint}` : ''}${said}`, {
    status,
    ...(code ? { upstreamCode: plainErrorText(code).slice(0, 64) } : {}),
  });
};

/** Seconds to wait from a `retry-after` header (60 when absent or unreadable, at most an hour). */
const retryAfterOf = (response: OutboundStream) => {
  const seconds = Number(response.headers['retry-after']);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds), 3600) : 60;
};

/** 429 from the upstream: a passing state, with when to try again (`details.retryAfter`, seconds). */
const rateLimited = (response: OutboundStream) => {
  const retryAfter = retryAfterOf(response);
  return new AppError(
    503,
    PROMOTION_ERRORS.upstreamFailed,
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
