// @vitest-environment jsdom
import '@/test/dom';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ReferencedAlert } from '.';

describe('ReferencedAlert', () => {
  it('counts links from other workspaces without naming the entries', () => {
    render(
      <ReferencedAlert
        referrers={[]}
        otherWorkspaceLinks={{
          entries: 2,
          workspaces: [{ workspace: { key: 'blog', name: 'Blog' }, entries: 2 }],
        }}
        models={new Map()}
        onDismiss={() => undefined}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(
      '2 published entries in other workspaces link to it. Remove those links or unpublish those entries in their workspaces first.',
    );
    expect(alert.textContent).not.toContain('Also linked');
    expect(screen.getByRole('listitem').textContent).toBe('Blog: 2 entries');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('adds the other workspaces to the entries of this one it lists', () => {
    render(
      <ReferencedAlert
        referrers={[{ entryId: 'e1', modelId: 'm1', locale: 'en', state: 'published' }] as never}
        otherWorkspaceLinks={{ entries: 1 }}
        models={new Map()}
        onDismiss={() => undefined}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Remove the links in these entries first.');
    expect(alert.textContent).toContain('Also linked from 1 published entry in another workspace.');
  });
});
