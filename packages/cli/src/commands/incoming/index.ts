import { parseArgs } from 'node:util';
import type { IncomingChangeSet, ShapioClient } from '@shapio/client';
import { UsageError } from '../../helpers/usageError.js';
import {
  CONNECTION_FLAGS,
  CONNECTION_USAGE,
  connect,
  EXIT_OK,
  findEnvironment,
  runCommand,
} from '../../promotion/connection.js';
import { formatIncoming } from '../../promotion/format.js';
import type { CliCommand } from '../../types.js';

const USAGE = `shapio incoming <environment> [--all] ${CONNECTION_USAGE}`;

/** Every page of an environment's shipped sets (`all`), or the newest page with whether more exist. */
export const readIncoming = async (
  client: ShapioClient,
  environmentId: string,
  all: boolean,
): Promise<{ items: IncomingChangeSet[]; more: boolean }> => {
  const items: IncomingChangeSet[] = [];
  let cursor: string | null = null;
  do {
    const page = await client.admin.environments.incoming(environmentId, cursor ? { cursor } : {});
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (all && cursor);
  return { items, more: cursor !== null };
};

/** `shapio incoming <environment>`: the shipped change sets an environment offers, newest first. */
export const incomingCommand: CliCommand = {
  summary: 'List the shipped change sets an environment offers to pull, newest first, marked when pulled',
  usage: USAGE,
  run: (args, io) =>
    runCommand('shapio incoming', USAGE, io, async () => {
      const { values, positionals } = parseArgs({
        args: [...args],
        options: { ...CONNECTION_FLAGS, all: { type: 'boolean', default: false } },
        allowPositionals: true,
      });
      const [name, ...extra] = positionals;
      if (!name || extra.length > 0) {
        throw new UsageError('Name exactly one environment');
      }
      const { client } = connect(values, io);
      const environment = await findEnvironment(client, name);
      const { items, more } = await readIncoming(client, environment.id, values.all);
      io.stdout(formatIncoming(items));
      if (more) {
        io.stdout('More shipped change sets exist: pass --all to list every one.\n');
      }
      return EXIT_OK;
    }),
};
