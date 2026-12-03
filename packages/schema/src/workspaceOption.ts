import { KEY_PATTERN } from './ids.js';

/**
 * The workspace a command-line tool (the `shapio` CLI, `shapio-mcp`) works on. `--workspace` is the documented
 * flag and `SHAPIO_WORKSPACE` the documented variable; `--site` and `SHAPIO_SITE` (their names before 0.8.2) keep
 * working. The flags win over the environment; within each pair, two different keys are refused rather than
 * guessed, and the key must be a workspace key (`KEY_PATTERN`). Each tool reports a `WorkspaceOptionError` its
 * own way (the CLI as a usage error).
 */
export type WorkspaceFlagValues = { workspace?: string | undefined; site?: string | undefined };

export class WorkspaceOptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceOptionError';
  }
}

type Named = { name: string; value: string | undefined };

const present = (value: string | undefined) => value?.trim() || undefined;

/** One key from a documented spelling and its older one; both set and different is refused. */
const pickOne = (current: Named, older: Named): string | undefined => {
  const first = present(current.value);
  const second = present(older.value);
  if (first !== undefined && second !== undefined && first !== second) {
    throw new WorkspaceOptionError(
      `${current.name} "${first}" and ${older.name} "${second}" name different workspaces: set one of them`,
    );
  }
  const key = first ?? second;
  if (key !== undefined && !KEY_PATTERN.test(key)) {
    const name = first !== undefined ? current.name : older.name;
    throw new WorkspaceOptionError(
      `${name} "${key}" is not a workspace key (lower case, starting with a letter)`,
    );
  }
  return key;
};

/** The key `--workspace` (or `--site`) names, if either is set. */
export const workspaceFromFlags = (values: WorkspaceFlagValues): string | undefined =>
  pickOne({ name: '--workspace', value: values.workspace }, { name: '--site', value: values.site });

/** The key `SHAPIO_WORKSPACE` (or `SHAPIO_SITE`) names, if either is set. */
export const workspaceFromEnv = (env: Readonly<Record<string, string | undefined>>): string | undefined =>
  pickOne(
    { name: 'SHAPIO_WORKSPACE', value: env.SHAPIO_WORKSPACE },
    { name: 'SHAPIO_SITE', value: env.SHAPIO_SITE },
  );

/** The flags, else the environment; undefined lets the instance decide (the token's workspace, else the primary). */
export const resolveWorkspace = (
  values: WorkspaceFlagValues,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined => workspaceFromFlags(values) ?? workspaceFromEnv(env);
