import { AppError } from '../helpers/appError.js';

/**
 * Secrets taken from the server environment instead of being stored: an admin enters `${ENV:VAR_NAME}`
 * as the secret's value. The reference (only the variable name) is stored as-is; the value is read from the
 * environment each time it is used, so rotating it is a matter of changing the variable and restarting.
 */
const ENV_REFERENCE = /^\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** The variable name of a `${ENV:NAME}` reference, or undefined for a literal value. */
export const parseEnvReference = (value: string): string | undefined => ENV_REFERENCE.exec(value.trim())?.[1];

export type SecretEnvironment = Readonly<Record<string, string | undefined>>;

/** Variables a reference may always name. SECRET_ENV_ALLOWLIST adds names or `PREFIX*` patterns. */
export const DEFAULT_SECRET_ENV_PREFIX = 'SHAPIO_SECRET_';

/**
 * The only variables an environment's read token may come from (plan promotion §8). An environment sends its
 * token as a bearer token to a URL the admin chose, so it may read nothing else: no deployment secret, no
 * server setting. No other feature reads these variables, whatever SECRET_ENV_ALLOWLIST says.
 */
export const UPSTREAM_TOKEN_ENV_PREFIX = 'SHAPIO_UPSTREAM_TOKEN_';

/** Whether an environment's read token may come from `variable`. */
export const isUpstreamTokenEnv = (variable: string): boolean =>
  variable.startsWith(UPSTREAM_TOKEN_ENV_PREFIX) && variable.length > UPSTREAM_TOKEN_ENV_PREFIX.length;

/**
 * Where the operator lets a token variable be sent (security review N1): `SHAPIO_UPSTREAM_TOKEN_<NAME>` is
 * usable only by an environment whose URL is `SHAPIO_UPSTREAM_URL_<NAME>`, so an admin who may manage
 * environments cannot point one at their own server and have another workspace's token sent there.
 */
export const UPSTREAM_URL_ENV_PREFIX = 'SHAPIO_UPSTREAM_URL_';

/** The variable that binds the token variable `variable` to its URL. */
export const upstreamUrlEnvOf = (variable: string): string =>
  `${UPSTREAM_URL_ENV_PREFIX}${variable.slice(UPSTREAM_TOKEN_ENV_PREFIX.length)}`;

/**
 * Which workspace of this instance may use a token variable (security review M1): `SHAPIO_UPSTREAM_TOKEN_<NAME>`
 * is usable only by an environment of the workspace whose key is `SHAPIO_UPSTREAM_WORKSPACE_<NAME>`, so an
 * admin of another workspace cannot pull through it.
 */
export const UPSTREAM_WORKSPACE_ENV_PREFIX = 'SHAPIO_UPSTREAM_WORKSPACE_';

/** The variable that binds the token variable `variable` to the workspace of this instance that may use it. */
export const upstreamWorkspaceEnvOf = (variable: string): string =>
  `${UPSTREAM_WORKSPACE_ENV_PREFIX}${variable.slice(UPSTREAM_TOKEN_ENV_PREFIX.length)}`;

/**
 * The refusal for a token variable that is not bound to the environment's URL and workspace. The same answer
 * whichever binding is unset or does not match: it never says which, nor what the bound values are.
 */
export const upstreamTokenEnvUnbound = (variable: string) =>
  new AppError(
    400,
    'SECRET_ENV_NOT_ALLOWED',
    `The read token cannot come from ${variable} here: the server operator must set ` +
      `${upstreamUrlEnvOf(variable)} to the environment's URL and ${upstreamWorkspaceEnvOf(variable)} to ` +
      `the key of the workspace that uses it`,
    { secret: 'token', variable },
  );

/**
 * Whether a reference may read `variable`. Only variables the operator set aside for secrets qualify, so an
 * admin cannot point a connection at the server's own settings (SESSION_SECRET, SMTP_PASSWORD, DATABASE_URL…)
 * and use the outbound signature as an oracle for them. Upstream read tokens are never readable here.
 */
export const isSecretEnvAllowed = (variable: string, allowlist: readonly string[]): boolean =>
  !variable.startsWith(UPSTREAM_TOKEN_ENV_PREFIX) &&
  [`${DEFAULT_SECRET_ENV_PREFIX}*`, ...allowlist].some((entry) =>
    entry.endsWith('*') ? variable.startsWith(entry.slice(0, -1)) : variable === entry,
  );

export const secretEnvNotAllowed = (secret: string, variable: string) =>
  new AppError(
    400,
    'SECRET_ENV_NOT_ALLOWED',
    `The secret "${secret}" cannot come from ${variable}: environment references must name a variable that ` +
      `starts with ${DEFAULT_SECRET_ENV_PREFIX} or is listed in SECRET_ENV_ALLOWLIST`,
    { secret, variable },
  );

export const upstreamTokenEnvNotAllowed = (variable: string) =>
  new AppError(
    400,
    'SECRET_ENV_NOT_ALLOWED',
    `The read token cannot come from ${variable}: an environment's token may only come from a variable ` +
      `whose name starts with ${UPSTREAM_TOKEN_ENV_PREFIX}`,
    { secret: 'token', variable },
  );

export const secretEnvMissing = (secret: string, variable: string) =>
  new AppError(
    503,
    'SECRET_ENV_MISSING',
    `The secret "${secret}" comes from the environment variable ${variable}, which is not set on this server`,
    { secret, variable },
  );

/** Stored references as a name → variable map (anything malformed is ignored). */
export const envRefsOf = (value: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries((value ?? {}) as Record<string, unknown>).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry[1]),
    ),
  );

/**
 * Literal secrets plus referenced ones read from `env`. `strict` throws for an unset or disallowed variable
 * (sending, testing); otherwise the secret is left out (saving, where the variable may only exist on the
 * worker). A reference stored before an allowlist change is refused here rather than read.
 */
export const resolveSecretValues = (
  literal: Record<string, string>,
  refs: Record<string, string>,
  env: SecretEnvironment,
  { strict, allowlist }: { strict: boolean; allowlist: readonly string[] },
): Record<string, string> => {
  const resolved = { ...literal };
  for (const [secret, variable] of Object.entries(refs)) {
    if (!isSecretEnvAllowed(variable, allowlist)) {
      if (strict) {
        throw secretEnvNotAllowed(secret, variable);
      }
      delete resolved[secret];
      continue;
    }
    const value = env[variable];
    if (value === undefined || value === '') {
      if (strict) {
        throw secretEnvMissing(secret, variable);
      }
      delete resolved[secret];
      continue;
    }
    resolved[secret] = value;
  }
  return resolved;
};
