import { parseArgs } from 'node:util';
import {
  UPSTREAM_TOKEN_ENV_PREFIX,
  UPSTREAM_URL_ENV_PREFIX,
  UPSTREAM_WORKSPACE_ENV_PREFIX,
  type CreateEnvironmentInput,
} from '@shapio/client';
import { UsageError } from '../../helpers/usageError.js';
import {
  CONNECTION_FLAGS,
  CONNECTION_USAGE,
  connect,
  EXIT_FAILED,
  EXIT_OK,
  findEnvironment,
  runCommand,
} from '../../promotion/connection.js';
import { formatEnvironments, formatTestResult } from '../../promotion/format.js';
import type { CliCommand, CliIo } from '../../types.js';

/** The variable `environments add` reads the upstream's token from unless `--upstream-token-env` names another. */
export const DEFAULT_UPSTREAM_TOKEN_ENV = 'SHAPIO_UPSTREAM_TOKEN';

/** A server variable name as `${ENV:NAME}` takes it. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

const oneName = (positionals: readonly string[]) => {
  const [name, ...extra] = positionals;
  if (!name || extra.length > 0) {
    throw new UsageError('Name exactly one environment');
  }
  return name;
};

const LIST_USAGE = `shapio environments list ${CONNECTION_USAGE}`;

const listCommand: CliCommand = {
  summary: 'List the environments this workspace pulls change sets from',
  usage: LIST_USAGE,
  run: (args, io) =>
    runCommand('shapio environments list', LIST_USAGE, io, async () => {
      const { values } = parseArgs({ args: [...args], options: CONNECTION_FLAGS, allowPositionals: false });
      const { client } = connect(values, io);
      io.stdout(formatEnvironments(await client.admin.environments.list()));
      return EXIT_OK;
    }),
};

const ADD_USAGE =
  `shapio environments add --name <name> --upstream-url <origin> --upstream-workspace <key> ` +
  `[--upstream-token-env <VAR> | --upstream-token-ref <NAME>] [--allow-private-network] ${CONNECTION_USAGE}` +
  "\n  The upstream's read token (a token whose role holds only changes.export) is read from\n" +
  '  $SHAPIO_UPSTREAM_TOKEN, or the variable --upstream-token-env names, never from a flag. Or\n' +
  `  --upstream-token-ref ${UPSTREAM_TOKEN_ENV_PREFIX}<NAME>: the pulling server reads it from its own variable\n` +
  `  of that name. The server operator binds it: ${UPSTREAM_URL_ENV_PREFIX}<NAME> is the --upstream-url and\n` +
  `  ${UPSTREAM_WORKSPACE_ENV_PREFIX}<NAME> the key of the workspace here that uses it (e.g.\n` +
  `  ${UPSTREAM_TOKEN_ENV_PREFIX}STAGING, ${UPSTREAM_URL_ENV_PREFIX}STAGING, and ${UPSTREAM_WORKSPACE_ENV_PREFIX}STAGING).`;

/**
 * The upstream's read token: from a variable of this shell (default SHAPIO_UPSTREAM_TOKEN), never from a flag,
 * so it stays out of the shell history; or `--upstream-token-ref NAME`, a variable of the pulling server that
 * holds it (sent as `${ENV:NAME}`; the server reads only `SHAPIO_UPSTREAM_TOKEN_<NAME>` variables for it, each
 * bound to the URL in `SHAPIO_UPSTREAM_URL_<NAME>` and the workspace in `SHAPIO_UPSTREAM_WORKSPACE_<NAME>`).
 */
const upstreamToken = (
  values: { 'upstream-token-env'?: string; 'upstream-token-ref'?: string },
  io: CliIo,
) => {
  const ref = values['upstream-token-ref'];
  if (ref !== undefined) {
    if (values['upstream-token-env'] !== undefined) {
      throw new UsageError('Pass --upstream-token-env or --upstream-token-ref, not both');
    }
    if (
      !ENV_NAME.test(ref) ||
      !ref.startsWith(UPSTREAM_TOKEN_ENV_PREFIX) ||
      ref === UPSTREAM_TOKEN_ENV_PREFIX
    ) {
      throw new UsageError(
        `--upstream-token-ref takes the name of a server variable ${UPSTREAM_TOKEN_ENV_PREFIX}<NAME> ` +
          `(e.g. ${UPSTREAM_TOKEN_ENV_PREFIX}STAGING); the server reads an environment's token from no other ` +
          `variable, and only when the server operator set ${UPSTREAM_URL_ENV_PREFIX}<NAME> to the environment's URL ` +
          `and ${UPSTREAM_WORKSPACE_ENV_PREFIX}<NAME> to the key of this workspace`,
      );
    }
    return `\${ENV:${ref}}`;
  }
  const variable = values['upstream-token-env'] ?? DEFAULT_UPSTREAM_TOKEN_ENV;
  const token = io.env[variable]?.trim();
  if (!token) {
    throw new UsageError(
      `Set ${variable} to the upstream's read token (a token whose role holds only changes.export), ` +
        `or pass --upstream-token-ref with the name of the pulling server's ${UPSTREAM_TOKEN_ENV_PREFIX}* variable that holds it`,
    );
  }
  return token;
};

const addCommand: CliCommand = {
  summary: 'Add an environment: an upstream instance and workspace to pull shipped change sets from',
  usage: ADD_USAGE,
  run: (args, io) =>
    runCommand('shapio environments add', ADD_USAGE, io, async () => {
      const { values } = parseArgs({
        args: [...args],
        options: {
          ...CONNECTION_FLAGS,
          name: { type: 'string' },
          'upstream-url': { type: 'string' },
          'upstream-workspace': { type: 'string' },
          'upstream-token-env': { type: 'string' },
          'upstream-token-ref': { type: 'string' },
          'allow-private-network': { type: 'boolean', default: false },
        },
        allowPositionals: false,
      });
      const name = values.name?.trim();
      const url = values['upstream-url']?.trim();
      const upstreamSiteKey = values['upstream-workspace']?.trim();
      if (!name || !url || !upstreamSiteKey) {
        throw new UsageError('--name, --upstream-url, and --upstream-workspace are required');
      }
      const body: CreateEnvironmentInput = {
        name,
        url,
        upstreamSiteKey,
        token: upstreamToken(values, io),
        ...(values['allow-private-network'] ? { allowPrivateNetwork: true } : {}),
      };
      const { client } = connect(values, io);
      const created = await client.admin.environments.create(body);
      io.stdout(
        `Added environment ${created.name} (${created.id}). Check it with: shapio environments test "${created.name}"\n`,
      );
      return EXIT_OK;
    }),
};

const TEST_USAGE = `shapio environments test <name> ${CONNECTION_USAGE}`;

const testCommand: CliCommand = {
  summary: "Reach an environment and run a pull's checks (version, workspace, and export-only token)",
  usage: TEST_USAGE,
  run: (args, io) =>
    runCommand('shapio environments test', TEST_USAGE, io, async () => {
      const { values, positionals } = parseArgs({
        args: [...args],
        options: CONNECTION_FLAGS,
        allowPositionals: true,
      });
      const { client } = connect(values, io);
      const environment = await findEnvironment(client, oneName(positionals));
      const result = await client.admin.environments.test(environment.id);
      (result.ok ? io.stdout : io.stderr)(formatTestResult(environment, result));
      return result.ok ? EXIT_OK : EXIT_FAILED;
    }),
};

const REMOVE_USAGE = `shapio environments remove <name> ${CONNECTION_USAGE}`;

const removeCommand: CliCommand = {
  summary: 'Remove an environment (refused while a pull through it is running)',
  usage: REMOVE_USAGE,
  run: (args, io) =>
    runCommand('shapio environments remove', REMOVE_USAGE, io, async () => {
      const { values, positionals } = parseArgs({
        args: [...args],
        options: CONNECTION_FLAGS,
        allowPositionals: true,
      });
      const { client } = connect(values, io);
      const environment = await findEnvironment(client, oneName(positionals));
      await client.admin.environments.remove(environment.id);
      io.stdout(`Removed environment ${environment.name}.\n`);
      return EXIT_OK;
    }),
};

export const ENVIRONMENT_SUBCOMMANDS: Readonly<Record<string, CliCommand>> = {
  list: listCommand,
  add: addCommand,
  test: testCommand,
  remove: removeCommand,
};
