/**
 * Exponential backoff with equal jitter: attempt n (from 1) waits between half and all of
 * min(baseMs * 2^(n-1), maxMs). `random` is injectable for tests.
 */
export const backoffDelayMs = (
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number => {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
};
