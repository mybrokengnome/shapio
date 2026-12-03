import { parseArgs } from 'node:util';
import {
  PROMOTION_ERROR_CODES,
  ShapioApiError,
  type Environment,
  type PromotionOverwrite,
  type ShapioClient,
} from '@shapio/client';
import { UsageError } from '../../helpers/usageError.js';
import {
  CONNECTION_FLAGS,
  CONNECTION_USAGE,
  connect,
  describeCode,
  describeError,
  EXIT_CONFLICTS,
  EXIT_FAILED,
  EXIT_OK,
  findEnvironment,
  runCommand,
} from '../../promotion/connection.js';
import {
  overwritesFor,
  shipArrived,
  waitForPull,
  WaitTimeout,
  type ShipOptions,
} from '../../promotion/follow.js';
import { formatPlan, formatPlanSummary, formatTargetMoved } from '../../promotion/format.js';
import type { CliCommand, CliIo } from '../../types.js';
import { readIncoming } from '../incoming/index.js';

const USAGE =
  'shapio pull <environment> <change set ID or title> [--dry-run] [--overwrite <entry ID>[/<locale>] ...] ' +
  '[--use-upstream <content type API ID or ID> ...] ' +
  `[--ship [--allow-breaking] [--allow-destructive]] [--wait-timeout <s>] ${CONNECTION_USAGE}\n` +
  '  Exit codes: 0 done (or nothing to change here), 1 an error or a refusal, 2 conflicts (nothing pulled:\n' +
  '  conflicts, or already pulled; or the ship found this workspace changed since the pull).';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PullFlags = {
  dryRun: boolean;
  overwrite: string[];
  useUpstream: string[];
  ship: boolean;
  shipOptions: ShipOptions;
};

/** The upstream set by ID, or by its exact title among the environment's shipped sets (one match only). */
const resolveChangeSetId = async (client: ShapioClient, environment: Environment, ref: string) => {
  if (UUID.test(ref)) {
    return ref;
  }
  const { items } = await readIncoming(client, environment.id, true);
  const matches = items.filter((set) => set.title === ref);
  if (matches.length === 1 && matches[0]) {
    return matches[0].id;
  }
  if (matches.length === 0) {
    throw new UsageError(
      `${environment.name} has no shipped change set titled "${ref}" (see shapio incoming)`,
    );
  }
  throw new UsageError(
    `${matches.length} shipped change sets on ${environment.name} are titled "${ref}": name one by ID ` +
      `(${matches.map((set) => set.id).join(', ')})`,
  );
};

/**
 * The dry run, again with the pins of what `--overwrite` and `--use-upstream` name when they name anything.
 */
const planPull = async (
  client: ShapioClient,
  environment: Environment,
  changeSetId: string,
  flags: Pick<PullFlags, 'overwrite' | 'useUpstream'>,
) => {
  const first = await client.admin.environments.dryRun(environment.id, { changeSetId });
  // Already pulled: the plan is empty, so there is nothing to choose.
  if (first.alreadyPulled || (flags.overwrite.length === 0 && flags.useUpstream.length === 0)) {
    return { plan: first, overwrite: [] as PromotionOverwrite[] };
  }
  const overwrite = overwritesFor(first, flags.overwrite, flags.useUpstream);
  const plan = await client.admin.environments.dryRun(environment.id, { changeSetId, overwrite });
  return { plan, overwrite };
};

/** Ships the arrived set; a ship the guard stops (this workspace changed since the pull) is a conflict. */
const ship = async (client: ShapioClient, changeSetId: string, options: ShipOptions, io: CliIo) => {
  io.stdout('Shipping it...\n');
  try {
    const shipped = await shipArrived(client, changeSetId, options);
    if (shipped.status === 'shipped') {
      io.stdout(`Shipped as snapshot ${shipped.shippedSnapshot ?? '?'}.\n`);
      return EXIT_OK;
    }
    const code = shipped.error?.code ?? '';
    io.stderr(`The ship ended ${shipped.status}: ${code}: ${shipped.error?.message ?? ''}\n`);
    if (code === PROMOTION_ERROR_CODES.targetMoved) {
      io.stderr(formatTargetMoved(shipped.error?.details));
      return EXIT_CONFLICTS;
    }
    return EXIT_FAILED;
  } catch (error) {
    if (!(error instanceof ShapioApiError)) {
      throw error;
    }
    io.stderr(`The change set ${changeSetId} stays open: ${describeError(error)}\n`);
    if (error.code === PROMOTION_ERROR_CODES.targetMoved) {
      io.stderr(formatTargetMoved(error.details));
      return EXIT_CONFLICTS;
    }
    return EXIT_FAILED;
  }
};

/** Starts the pull; a set here that already holds the upstream set is a conflict. */
const startPull = async (
  client: ShapioClient,
  environment: Environment,
  changeSetId: string,
  overwrite: PromotionOverwrite[],
  io: CliIo,
) => {
  try {
    return await client.admin.promotions.pull({
      environmentId: environment.id,
      changeSetId,
      ...(overwrite.length > 0 ? { overwrite } : {}),
    });
  } catch (error) {
    if (error instanceof ShapioApiError && error.code === PROMOTION_ERROR_CODES.alreadyPulled) {
      const held = (error.details as { changeSetId?: string } | undefined)?.changeSetId;
      io.stderr(`Already pulled${held ? ` as change set ${held}` : ''}: ${error.message}\n`);
      return undefined;
    }
    throw error;
  }
};

const runPull = async (
  client: ShapioClient,
  environment: Environment,
  changeSetId: string,
  flags: PullFlags,
  io: CliIo,
) => {
  const { plan, overwrite } = await planPull(client, environment, changeSetId, flags);
  io.stdout(formatPlan(plan, environment.name));
  // A set here already holds the upstream set: a pull would be refused (the plan is empty then).
  const pullable = plan.ok && !plan.alreadyPulled;
  if (flags.dryRun) {
    return pullable ? EXIT_OK : EXIT_CONFLICTS;
  }
  if (!pullable) {
    io.stderr('Nothing was pulled.\n');
    return EXIT_CONFLICTS;
  }
  const started = await startPull(client, environment, changeSetId, overwrite, io);
  if (!started) {
    return EXIT_CONFLICTS;
  }
  io.stdout(`Pulling (pull ${started.id})...\n`);
  const ended = await waitForPull(client, started, flags.shipOptions.timeoutMs, io);
  if (ended.status === 'refused') {
    if (ended.plan) {
      io.stderr(formatPlanSummary(ended.plan));
    }
    io.stderr(`The pull was refused: ${ended.error?.message ?? 'conflicts'}. Nothing was pulled.\n`);
    return EXIT_CONFLICTS;
  }
  if (ended.status === 'done' && ended.nothingToChange) {
    io.stdout(
      'Nothing to change here: this workspace already matches what the set leaves. No change set was created.\n',
    );
    return EXIT_OK;
  }
  if (ended.status !== 'done' || !ended.changeSetId) {
    const error = ended.error ? describeCode(ended.error.code, ended.error.message, ended.error.details) : '';
    io.stderr(`The pull ended ${ended.status}: ${error}\n`);
    return EXIT_FAILED;
  }
  io.stdout(`Arrived as open change set ${ended.changeSetId}.\n`);
  if (!flags.ship) {
    io.stdout('Review and ship it like any change set (or pull with --ship).\n');
    return EXIT_OK;
  }
  return ship(client, ended.changeSetId, flags.shipOptions, io);
};

/**
 * `shapio pull <environment> <change set>`: pulls a shipped change set from an environment into this workspace
 * as an open change set. It always prints the dry run first and pulls only when it found no conflicts left
 * (`--overwrite` replaces this workspace's changed content with the upstream's, `--use-upstream` takes the
 * upstream's version of a content type the set's entries need that differs here), then follows the pull to its
 * end. `--ship` ships the arrived set under the workspace's own approval workflow and acknowledgements.
 */
export const pullCommand: CliCommand = {
  summary: 'Pull a shipped change set from an environment into this workspace (prints the dry run first)',
  usage: USAGE,
  run: (args, io) =>
    runCommand('shapio pull', USAGE, io, async () => {
      const { values, positionals } = parseArgs({
        args: [...args],
        options: {
          ...CONNECTION_FLAGS,
          'dry-run': { type: 'boolean', default: false },
          overwrite: { type: 'string', multiple: true, default: [] },
          'use-upstream': { type: 'string', multiple: true, default: [] },
          ship: { type: 'boolean', default: false },
          'allow-breaking': { type: 'boolean', default: false },
          'allow-destructive': { type: 'boolean', default: false },
          'wait-timeout': { type: 'string' },
        },
        allowPositionals: true,
      });
      const [environmentRef, setRef, ...extra] = positionals;
      if (!environmentRef || !setRef || extra.length > 0) {
        throw new UsageError('Name one environment and one of its shipped change sets');
      }
      if (values['dry-run'] && values.ship) {
        throw new UsageError('--dry-run pulls nothing, so it cannot --ship');
      }
      const waitSeconds = Number(values['wait-timeout'] ?? 600);
      if (!Number.isFinite(waitSeconds) || waitSeconds <= 0) {
        throw new UsageError('--wait-timeout must be a positive number of seconds');
      }
      const { client } = connect(values, io);
      const environment = await findEnvironment(client, environmentRef);
      const changeSetId = await resolveChangeSetId(client, environment, setRef);
      const flags: PullFlags = {
        dryRun: values['dry-run'],
        overwrite: values.overwrite,
        useUpstream: values['use-upstream'],
        ship: values.ship,
        shipOptions: {
          allowBreaking: values['allow-breaking'],
          allowDestructive: values['allow-destructive'],
          timeoutMs: waitSeconds * 1000,
        },
      };
      try {
        return await runPull(client, environment, changeSetId, flags, io);
      } catch (error) {
        if (error instanceof WaitTimeout) {
          io.stderr(`${error.message}\n`);
          return EXIT_FAILED;
        }
        throw error;
      }
    }),
};
