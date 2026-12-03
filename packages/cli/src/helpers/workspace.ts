import {
  resolveWorkspace as resolveWorkspaceOption,
  workspaceFromEnv as workspaceOptionFromEnv,
  workspaceFromFlags as workspaceOptionFromFlags,
  WorkspaceOptionError,
  type WorkspaceFlagValues,
} from '@shapio/schema';
import { UsageError } from './usageError.js';

/**
 * The workspace a remote command works on, read by `@shapio/schema`'s workspace options (`--workspace`, else
 * `SHAPIO_WORKSPACE`; `--site` and `SHAPIO_SITE` keep working, left out of the help). A refused value is a usage
 * error. What the command then sends to the instance is unchanged (`Shapio-Site`), so it works with older servers.
 */
export const WORKSPACE_FLAGS = {
  workspace: { type: 'string' },
  site: { type: 'string' },
} as const;

export type { WorkspaceFlagValues };

const asUsageError = <T>(read: () => T): T => {
  try {
    return read();
  } catch (error) {
    throw error instanceof WorkspaceOptionError ? new UsageError(error.message) : error;
  }
};

/** The key `--workspace` (or `--site`) names, if either is set. */
export const workspaceFromFlags = (values: WorkspaceFlagValues): string | undefined =>
  asUsageError(() => workspaceOptionFromFlags(values));

/** The key `SHAPIO_WORKSPACE` (or `SHAPIO_SITE`) names, if either is set. */
export const workspaceFromEnv = (env: Readonly<Record<string, string | undefined>>): string | undefined =>
  asUsageError(() => workspaceOptionFromEnv(env));

/** The flags, else the environment; undefined lets the instance decide (the token's workspace, else the primary). */
export const resolveWorkspace = (
  values: WorkspaceFlagValues,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined => asUsageError(() => resolveWorkspaceOption(values, env));
