import {
  createClient,
  PROMOTION_ERROR_CODES,
  ShapioApiError,
  type Environment,
  type PromotionUpstreamBusyDetails,
  type ShapioClient,
} from '@shapio/client';
import {
  CONNECTION_FLAGS,
  CONNECTION_USAGE,
  resolveConnection,
  type ConnectionOptions,
} from '../commands/schema/options.js';
import { createRateLimitedFetch } from '../helpers/rateLimitRetry.js';
import { UsageError } from '../helpers/usageError.js';
import type { CliIo } from '../types.js';

/**
 * What `shapio environments`, `shapio incoming`, and `shapio pull` share: the connection to the instance that
 * pulls (the target), the client for it, how an environment is named on the command line, and how a failure
 * is printed. The target's admin token is never printed.
 */
export { CONNECTION_FLAGS, CONNECTION_USAGE };

/** Exit codes: 0 done, 1 an error or a refusal, 2 conflicts that stop a pull or its ship. */
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_CONFLICTS = 2;

/** The error code of a 429 answer (read from a copy, so the client still reads the body). */
const codeOf = async (response: Response): Promise<string | undefined> => {
  try {
    const body = (await response.clone().json()) as { error?: { code?: unknown } };
    return typeof body.error?.code === 'string' ? body.error.code : undefined;
  } catch {
    return undefined;
  }
};

/** 429 answers reported at once with their wait, never waited out (the wait can be minutes). */
const REPORTED_BUSY: ReadonlySet<string> = new Set([
  PROMOTION_ERROR_CODES.upstreamBusy,
  PROMOTION_ERROR_CODES.dryRunBusy,
]);

/**
 * This instance's own request rate limit is waited out; the upstream's (relayed as PROMOTION_UPSTREAM_BUSY) and
 * a busy dry run (PROMOTION_DRY_RUN_BUSY) are reported at once instead.
 */
const waitOutOwnLimit = async (response: Response) => !REPORTED_BUSY.has((await codeOf(response)) ?? '');

export const clientFor = (connection: ConnectionOptions): ShapioClient =>
  createClient({
    baseUrl: connection.baseUrl,
    token: connection.token,
    ...(connection.site ? { site: connection.site } : {}),
    fetch: createRateLimitedFetch(globalThis.fetch, waitOutOwnLimit),
  });

/** The connection from `--url`, `--token`, and `--workspace` (or their variables), and a client for it. */
export const connect = (
  values: Parameters<typeof resolveConnection>[0],
  io: CliIo,
): { connection: ConnectionOptions; client: ShapioClient } => {
  const connection = resolveConnection(values, io);
  return { connection, client: clientFor(connection) };
};

/** An environment of the workspace by ID or by name (names are unique per workspace, case ignored). */
export const findEnvironment = async (client: ShapioClient, ref: string): Promise<Environment> => {
  const environments = await client.admin.environments.list();
  const wanted = ref.trim().toLowerCase();
  const found =
    environments.find((environment) => environment.id === ref) ??
    environments.find((environment) => environment.name.toLowerCase() === wanted);
  if (!found) {
    const known = environments.map((environment) => environment.name).join(', ') || '(none)';
    throw new UsageError(`No environment named "${ref}" in this workspace. Known: ${known}`);
  }
  return found;
};

const retryAfterOf = (details: unknown) => {
  const seconds = (details as Partial<PromotionUpstreamBusyDetails> | undefined)?.retryAfter;
  return typeof seconds === 'number' ? seconds : undefined;
};

/**
 * One line for a refusal or failure: the server's code and message (plain text), never a stack. The upstream's
 * rate limit reads as a plain sentence with the wait.
 */
export const describeError = (error: unknown): string => {
  if (error instanceof ShapioApiError) {
    return describeCode(error.code, error.message, error.details);
  }
  return error instanceof Error ? error.message : String(error);
};

/** `describeError` for an error a pull keeps (`Promotion.error`) or the server answered. */
export const describeCode = (code: string, message: string, details?: unknown): string => {
  const seconds = retryAfterOf(details);
  const again = `try again ${seconds === undefined ? 'when it is done' : `in ${seconds} seconds`}`;
  if (code === PROMOTION_ERROR_CODES.upstreamBusy) {
    return `the upstream is rate limiting; try again ${seconds === undefined ? 'later' : `in ${seconds} seconds`}`;
  }
  if (code === PROMOTION_ERROR_CODES.dryRunBusy) {
    return `another dry run is in progress; ${again}`;
  }
  return `${code}: ${message}`;
};

/**
 * Runs a command body: a usage error prints the message and the usage (exit 1), a server refusal or a network
 * failure prints one line (exit 1). Anything else is a bug and is thrown.
 */
export const runCommand = async (
  name: string,
  usage: string,
  io: CliIo,
  body: () => Promise<number>,
): Promise<number> => {
  try {
    return await body();
  } catch (error) {
    if (error instanceof UsageError || (error instanceof TypeError && 'code' in error)) {
      // parseArgs reports unknown or malformed options as a TypeError with an ERR_PARSE_ARGS_* code.
      io.stderr(`${name}: ${error.message}\nUsage: ${usage}\n`);
      return EXIT_FAILED;
    }
    if (error instanceof ShapioApiError || error instanceof TypeError) {
      // TypeError without a code: fetch could not reach the instance.
      io.stderr(`${name}: ${describeError(error)}\n`);
      return EXIT_FAILED;
    }
    throw error;
  }
};
