import { describe, expect, it } from 'vitest';
import { showValue } from './format.js';

describe('showValue', () => {
  it('shows a short value whole and an absent one as empty', () => {
    expect(showValue('Team')).toBe('"Team"');
    expect(showValue(null)).toBe('(empty)');
  });

  it('closes the quote of a long string after the ellipsis, within the limit', () => {
    const text = showValue('x'.repeat(200), 20);
    expect(text).toBe(`"${'x'.repeat(15)}..."`);
    expect(text).toHaveLength(20);
  });

  it('cuts a long object without inventing a closing bracket', () => {
    expect(showValue({ body: 'y'.repeat(200) }, 20)).toBe(`{"body":"${'y'.repeat(8)}...`);
  });
});
