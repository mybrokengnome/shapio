import { ShapioApiError } from '@shapio/client';
import { i18next } from '@/app/i18n';

/** The server's refusals of the read token's variable: not one it may read for this URL, or not set. */
const TOKEN_REFUSALS = new Set(['SECRET_ENV_NOT_ALLOWED', 'SECRET_ENV_MISSING']);

/**
 * A save refused because of the read token's `${ENV:...}` reference (`details.secret` is `token`): the form
 * shows it under the token field instead of above the buttons.
 */
export const isTokenRefusal = (error: unknown): error is ShapioApiError =>
  error instanceof ShapioApiError &&
  TOKEN_REFUSALS.has(error.code) &&
  typeof error.details === 'object' &&
  error.details !== null &&
  Reflect.get(error.details, 'secret') === 'token';

/**
 * What the token field says about a refusal. The server words a refused variable the same whichever binding
 * failed (URL, workspace, or the variable's name), so this says what all three must be.
 */
export const tokenRefusalMessage = (error: ShapioApiError): string => {
  if (error.code === 'SECRET_ENV_MISSING') {
    const variable: unknown =
      typeof error.details === 'object' && error.details !== null
        ? Reflect.get(error.details, 'variable')
        : null;
    return i18next.t('publishing.environments.tokenEnvMissing', {
      variable: typeof variable === 'string' ? variable : '',
    });
  }
  return i18next.t('publishing.environments.tokenEnvRefused');
};
