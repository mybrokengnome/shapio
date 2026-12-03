import { describe, expect, it } from 'vitest';
import { AppError } from './appError.js';
import { toErrorResponse } from './errorResponse.js';

const databaseError = (code: string) => Object.assign(new Error(`database said ${code}`), { code });

describe('toErrorResponse', () => {
  it('answers a lost deadlock or lock wait with a 409 to retry, never a 500 or the database text', () => {
    for (const code of ['40P01', '55P03', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']) {
      expect(toErrorResponse(databaseError(code))).toEqual({
        statusCode: 409,
        body: {
          error: { code: 'LOCK_CONFLICT', message: 'Someone else was saving at the same time. Try again.' },
        },
      });
    }
  });

  it('keeps other database errors internal', () => {
    expect(toErrorResponse(databaseError('23505'))).toEqual({
      statusCode: 500,
      body: { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } },
    });
  });

  it('answers an AppError as it is', () => {
    expect(toErrorResponse(new AppError(409, 'X', 'conflict')).statusCode).toBe(409);
  });
});
