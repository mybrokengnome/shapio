import { describe, expect, it } from 'vitest';
import { PROMOTION_ERROR_TEXT_LIMIT, PROMOTION_ERRORS } from '../../constants/promotion.js';
import { assertSameVersion, plainErrorText } from './client.js';

describe('assertSameVersion', () => {
  it('accepts the same major.minor, whatever the patch', () => {
    expect(() => assertSameVersion('0.10.3', '0.10.0')).not.toThrow();
  });

  it('refuses another minor with the stated message', () => {
    expect(() => assertSameVersion('0.11.1', '0.10.0')).toThrow(
      expect.objectContaining({
        code: PROMOTION_ERRORS.versionMismatch,
        message:
          'The upstream runs Shapio 0.11.1; this instance runs 0.10.0. Both must run the same 0.10.x version to pull.',
      }),
    );
  });

  it('refuses a version it cannot read', () => {
    expect(() => assertSameVersion('banana', '0.10.0')).toThrow(
      expect.objectContaining({ code: PROMOTION_ERRORS.versionMismatch }),
    );
  });
});

describe('plainErrorText', () => {
  it('drops control characters and caps the length', () => {
    expect(plainErrorText('a\u0000b\u001bc')).toBe('a b c');
    expect(plainErrorText('x'.repeat(10_000))).toHaveLength(PROMOTION_ERROR_TEXT_LIMIT);
  });
});
