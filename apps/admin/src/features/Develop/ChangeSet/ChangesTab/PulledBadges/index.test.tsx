// @vitest-environment jsdom
import '@/test/dom';
import type { ReviewEntryItem } from '@shapio/client';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PulledBadges } from '.';

const item = (pulled: boolean, overwrites = false) =>
  ({ itemId: 'i1', entryId: 'e1', locale: 'en', pulled, overwrites }) as unknown as ReviewEntryItem;

describe('pulled item badges', () => {
  it('marks a pulled item, and says when the pull chose to overwrite what was published here', () => {
    const { rerender } = render(<PulledBadges item={item(true)} />);
    expect(screen.getByText('Pulled')).toBeTruthy();
    expect(screen.queryByText('Overwrites changes here')).toBeNull();
    rerender(<PulledBadges item={item(true, true)} />);
    expect(screen.getByText('Overwrites changes here')).toBeTruthy();
  });

  it('shows nothing on an ordinary item', () => {
    const { container } = render(<PulledBadges item={item(false)} />);
    expect(container.textContent).toBe('');
  });
});
