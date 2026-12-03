import { createClient, ShapioApiError, type Environment, type ShapioClient } from '@shapio/client';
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

export const clientFor = (connection: ConnectionOptions): ShapioClient =>
  createClient({
    baseUrl: connection.baseUrl,
    token: connection.token,
    ...(connection.site ? { site: connection.site } : {}),
    fetch: createRateLimitedFetch(),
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

/** One line for a refusal or failure: the server's code and message (plain text), never a stack. */
export const describeError = (error: unknown): string => {
  if (error instanceof ShapioApiError) {
    return `${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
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
