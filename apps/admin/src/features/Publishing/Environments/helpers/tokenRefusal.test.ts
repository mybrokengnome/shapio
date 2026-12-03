import { ShapioApiError } from '@shapio/client';
import { beforeAll, describe, expect, it } from 'vitest';
import { initI18n } from '@/app/i18n';
import { isTokenRefusal, tokenRefusalMessage } from './tokenRefusal';

beforeAll(async () => {
  await initI18n();
});

const apiError = (code: string, details: unknown) =>
  new ShapioApiError(400, { error: { code, message: 'refused', details } });

describe('token refusal', () => {
  it('is a refused or missing variable for the read token', () => {
    expect(isTokenRefusal(apiError('SECRET_ENV_NOT_ALLOWED', { secret: 'token', variable: 'X' }))).toBe(true);
    expect(isTokenRefusal(apiError('SECRET_ENV_MISSING', { secret: 'token', variable: 'X' }))).toBe(true);
  });

  it('is not any other failure', () => {
    expect(isTokenRefusal(apiError('SECRET_ENV_NOT_ALLOWED', { secret: 'other' }))).toBe(false);
    expect(isTokenRefusal(apiError('VALIDATION_ERROR', { secret: 'token' }))).toBe(false);
    expect(isTokenRefusal(new Error('x'))).toBe(false);
  });

  it('says all three variables the operator sets, or which variable is not set', () => {
    expect(
      tokenRefusalMessage(apiError('SECRET_ENV_NOT_ALLOWED', { secret: 'token', variable: 'X' })),
    ).toContain('SHAPIO_UPSTREAM_WORKSPACE_NAME');
    expect(
      tokenRefusalMessage(
        apiError('SECRET_ENV_MISSING', { secret: 'token', variable: 'SHAPIO_UPSTREAM_TOKEN_A' }),
      ),
    ).toBe("SHAPIO_UPSTREAM_TOKEN_A isn't set on this server. Ask the server operator to set it.");
  });
});
