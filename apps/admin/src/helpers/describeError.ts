import { ShapioApiError } from '@shapio/client';
import { isBlockedRequest } from '@/api/errors';
import { i18next } from '@/app/i18n';
import { formatBytes } from '@/features/Media/helpers/formatBytes';
import en from '@/locales/en/translation.json';

/** A code with a sentence: its key, or the base of its plural keys (`<CODE>_one`, `<CODE>_other`). */
type KnownErrorCode = keyof typeof en.errors.codes extends infer Key
  ? Key extends `${infer Base}_${'one' | 'other'}`
    ? Base
    : Key
  : never;

const isKnownErrorCode = (code: string): code is KnownErrorCode =>
  Object.hasOwn(en.errors.codes, code) || Object.hasOwn(en.errors.codes, `${code}_one`);

const numberIn = (details: unknown, key: string): number => {
  const value: unknown = typeof details === 'object' && details !== null ? Reflect.get(details, key) : null;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
};

/** The values a code's sentence names, read from the error's `details` (only codes whose sentence has any). */
const PARAMS_OF: Partial<Record<KnownErrorCode, (details: unknown) => Record<string, string | number>>> = {
  PROMOTION_STAGED_LIMIT: (details) => ({
    adding: formatBytes(numberIn(details, 'adding')),
    held: formatBytes(numberIn(details, 'held')),
    limit: formatBytes(numberIn(details, 'limit')),
  }),
  PROMOTION_UPSTREAM_BUSY: (details) => ({ count: numberIn(details, 'retryAfter') }),
};

const translatedCode = (code: KnownErrorCode, details: unknown): string =>
  i18next.t(`errors.codes.${code}`, PARAMS_OF[code]?.(details) ?? {});

/** The translated sentence for a server error code, or undefined when the code has none. */
export const knownErrorMessage = (code: string, details?: unknown): string | undefined =>
  isKnownErrorCode(code) ? translatedCode(code, details) : undefined;

/**
 * An error a server kept (a pull's or a change set's `error`): its code's sentence, else the server's own
 * message.
 */
export const describeStoredError = (error: { code: string; message: string; details?: unknown }): string =>
  knownErrorMessage(error.code, error.details) ?? error.message;

/**
 * A human-readable, translated message for a failed request. Known server error codes have their own
 * translation (`errors.codes.<CODE>`), and a 403 from a firewall or proxy says so; otherwise the server's message is shown, which is more useful than a
 * generic one.
 */
export const describeError = (error: unknown): string => {
  if (isBlockedRequest(error)) {
    return i18next.t('common.blockedRequest');
  }
  if (error instanceof ShapioApiError) {
    return knownErrorMessage(error.code, error.details) ?? error.message;
  }
  if (error instanceof TypeError) {
    return i18next.t('errors.network');
  }
  return i18next.t('errors.unexpected');
};
