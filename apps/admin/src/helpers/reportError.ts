import { toast } from 'sonner';
import { isLockConflict } from '@/api/errors';
import { i18next } from '@/app/i18n';
import { describeError } from './describeError';

/** Logs a failure with context to the browser console. */
export const logError = (error: unknown, context: string) => {
  // eslint-disable-next-line no-console -- the browser console is the admin's log sink
  console.error(`[shapio-admin] ${context}`, error);
};

/**
 * Logs a failure and tells the user with a toast (never swallow errors). With `retry`, a lock conflict's toast
 * offers to try again, since nothing is wrong with what was sent.
 */
export const reportError = (error: unknown, context: string, retry?: () => void) => {
  logError(error, context);
  const message = describeError(error);
  toast.error(message, {
    id: `${context}:${message}`,
    // A retry the person has to act on stays until they do (or close it).
    ...(retry && isLockConflict(error)
      ? { action: { label: i18next.t('common.retry'), onClick: retry }, duration: Number.POSITIVE_INFINITY }
      : {}),
  });
};
