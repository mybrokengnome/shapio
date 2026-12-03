import { describe, expect, it } from 'vitest';
import { backoffDelayMs } from './backoff.js';

describe('backoffDelayMs', () => {
  it('grows exponentially from the base, between half and all of the ceiling', () => {
    expect(backoffDelayMs(1, 1000, 600_000, () => 0)).toBe(500);
    expect(backoffDelayMs(1, 1000, 600_000, () => 1)).toBe(1000);
    expect(backoffDelayMs(4, 1000, 600_000, () => 1)).toBe(8000);
    expect(backoffDelayMs(3, 100, 5000, () => 0.5)).toBe(300);
  });

  it('caps the ceiling', () => {
    expect(backoffDelayMs(50, 1000, 600_000, () => 1)).toBe(600_000);
    expect(backoffDelayMs(8, 100, 5000, () => 0)).toBe(2500);
  });
});
