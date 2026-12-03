// @vitest-environment jsdom
import '@/test/dom';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { InUse } from '.';

const names = new Map([['blog', 'Blog']]);
const nameOf = (key: string) => names.get(key);

describe('InUse', () => {
  it('explains entries that hold a new home back, per workspace when the server names them', () => {
    render(
      <InUse
        inUse={{
          reason: 'entriesElsewhere',
          entries: 3,
          sites: [
            { siteId: 'b', key: 'blog', entries: 2 },
            { siteId: 'g', key: null, entries: 1 },
          ],
        }}
        nameOf={nameOf}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain(
      'Other workspaces still have 3 entries of this type. Entries never move between workspaces',
    );
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Blog: 2 entries',
      'A deleted workspace: 1 entry',
    ]);
  });

  it('gives only the total of links from other workspaces when no breakdown is sent', () => {
    render(<InUse inUse={{ reason: 'linkedFromElsewhere', entries: 1 }} nameOf={nameOf} />);
    expect(screen.getByRole('alert').textContent).toBe(
      '1 published entry in another workspace still links to these entries. Remove that link or unpublish that entry first.',
    );
    expect(screen.queryByRole('list')).toBeNull();
  });
});
