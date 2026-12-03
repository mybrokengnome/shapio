import type { CliCommand, CliIo } from '../../types.js';
import { ENVIRONMENT_SUBCOMMANDS } from './subcommands.js';

const help = () =>
  `Usage:\n${Object.values(ENVIRONMENT_SUBCOMMANDS)
    .map((command) => `  ${command.usage}\n      ${command.summary}`)
    .join('\n')}\n`;

/**
 * `shapio environments <list|add|test|remove>`: the upstream instances the workspace pulls shipped change sets
 * from (`shapio incoming`, `shapio pull`). Managing them needs `deployments.manage`.
 */
export const environmentsCommand: CliCommand = {
  summary: 'Manage the environments this workspace pulls change sets from: list | add | test | remove',
  usage: Object.values(ENVIRONMENT_SUBCOMMANDS)
    .map((command) => command.usage)
    .join('\n'),
  run: async (args: readonly string[], io: CliIo) => {
    const [name, ...rest] = args;
    const command = name ? ENVIRONMENT_SUBCOMMANDS[name] : undefined;
    if (!command) {
      const asked = !name || name === 'help' || name === '--help';
      (asked ? io.stdout : io.stderr)(help());
      return asked ? 0 : 1;
    }
    return command.run(rest, io);
  },
};
