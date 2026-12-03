// @vitest-environment jsdom
import '@/test/dom';
import type { ChangeSet } from '@shapio/client';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TargetMoved } from '.';

vi.mock('../../hooks/useArrivedPull', () => ({ useArrivedPull: () => undefined }));

const SET = {
  id: 'set',
  items: [{ id: 'item-1', kind: 'entry', title: 'Launch post', entryId: 'entry-1' }],
} as unknown as Pick<ChangeSet, 'id' | 'items'>;

describe('target moved banner', () => {
  it('lists the entries that changed here, and counts the ones the shipper cannot see', () => {
    render(
      <TargetMoved
        set={SET}
        moved={{
          items: [
            { itemId: 'item-1', entryId: 'entry-1', locale: 'en' },
            { itemId: 'item-2', entryId: 'entry-2', locale: 'de' },
          ],
          hidden: 2,
        }}
      />,
    );
    const list = screen.getByRole('list', { name: 'Entries that changed here' });
    expect(list.textContent).toContain('Launch post (en)');
    expect(list.textContent).toContain('Untitled (de)');
    expect(list.textContent).not.toContain('entry-2');
    expect(list.textContent).toContain("and 2 more you can't see");
  });

  it('counts them alone when the shipper can see none', () => {
    render(<TargetMoved set={SET} moved={{ items: [], hidden: 1 }} />);
    expect(screen.getByRole('list', { name: 'Entries that changed here' }).textContent).toBe(
      "1 entry you can't see",
    );
  });
});
