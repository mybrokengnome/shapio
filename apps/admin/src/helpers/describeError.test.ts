import { ShapioApiError } from '@shapio/client';
import { beforeAll, describe, expect, it } from 'vitest';
import { initI18n } from '@/app/i18n';
import { describeError, describeStoredError } from './describeError';

beforeAll(async () => {
  await initI18n();
});

const apiError = (status: number, code: string, details: unknown) =>
  new ShapioApiError(status, { error: { code, message: 'Server text', details } });

describe('describeError', () => {
  it('counts the seconds an upstream asks to wait, one or many', () => {
    expect(describeError(apiError(429, 'PROMOTION_UPSTREAM_BUSY', { status: 429, retryAfter: 1 }))).toBe(
      'The upstream is rate limiting. Try again in 1 second.',
    );
    expect(describeError(apiError(429, 'PROMOTION_UPSTREAM_BUSY', { status: 429, retryAfter: 30 }))).toBe(
      'The upstream is rate limiting. Try again in 30 seconds.',
    );
  });

  it('names the sizes of a staged files limit', () => {
    const message = describeError(
      apiError(413, 'PROMOTION_STAGED_LIMIT', { adding: 2_000_000, held: 9_000_000, limit: 10_000_000 }),
    );
    expect(message).toContain('2 MB');
    expect(message).toContain('9 MB');
    expect(message).toContain('10 MB');
  });

  it('reads a kept error by its code, else by the server text', () => {
    expect(describeStoredError({ code: 'PROMOTION_TIMED_OUT', message: 'Server text' })).toBe(
      'The pull took too long and was stopped. Pull again.',
    );
    expect(describeStoredError({ code: 'SOMETHING_NEW', message: 'Server text' })).toBe('Server text');
  });
});
