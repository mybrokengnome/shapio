// @vitest-environment jsdom
import '@/test/dom';
import type { EntryReferrers } from '@shapio/client';
import type { ModelDefinition } from '@shapio/schema';
import type { UseQueryResult } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LinkedFrom } from '.';

const models = new Map<string, ModelDefinition>([
  [
    'm-post',
    {
      id: 'm-post',
      apiKey: 'post',
      label: 'Post',
      kind: 'collection',
      localized: true,
      draftAndPublish: true,
    },
  ],
  [
    'm-home',
    {
      id: 'm-home',
      apiKey: 'homepage',
      label: 'Homepage',
      kind: 'singleton',
      localized: false,
      draftAndPublish: true,
    },
  ],
] as unknown as Array<[string, ModelDefinition]>);

const loaded = (data: EntryReferrers) =>
  ({ isPending: false, isError: false, data }) as unknown as UseQueryResult<EntryReferrers>;

const renderSection = async (query: UseQueryResult<EntryReferrers>) => {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <LinkedFrom query={query} models={models} /> }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(<RouterProvider router={router} />);
  return (await screen.findByRole('heading', { level: 3, name: 'Linked from' })).closest(
    'section',
  ) as HTMLElement;
};

describe('LinkedFrom', () => {
  it('sums up, groups by type, links each entry with its status, and counts the rest', async () => {
    const section = await renderSection(
      loaded({
        referrers: [
          {
            entryId: 'p1',
            modelId: 'm-post',
            locale: 'fr',
            state: 'draft',
            title: 'Bonjour',
            status: 'published',
          },
          { entryId: 'p2', modelId: 'm-post', locale: 'en', state: 'draft', title: null, status: 'draft' },
          {
            entryId: 'h1',
            modelId: 'm-home',
            locale: 'en',
            state: 'published',
            title: 'Home',
            status: 'modified',
          },
        ],
        byModel: [
          { modelId: 'm-post', entries: 14 },
          { modelId: 'm-home', entries: 1 },
        ],
        otherWorkspaces: { entries: 0 },
      }),
    );
    expect(section.textContent).toContain('15 entries link here.');
    expect(
      within(section)
        .getAllByRole('heading', { level: 4 })
        .map((heading) => heading.textContent),
    ).toEqual(['Post · 14', 'Homepage']);
    expect(within(section).getByRole('link', { name: 'Bonjour' }).getAttribute('href')).toBe(
      '/content/post/p1?locale=fr',
    );
    expect(within(section).getByRole('link', { name: 'Untitled' }).getAttribute('href')).toBe(
      '/content/post/p2?locale=en',
    );
    expect(within(section).getByRole('link', { name: 'Home' }).getAttribute('href')).toBe(
      '/content/homepage/h1',
    );
    expect(section.textContent).toContain('and 12 more');
    expect(section.textContent).toContain('Changed');
  });

  it('says nothing links here', async () => {
    const section = await renderSection(
      loaded({ referrers: [], byModel: [], otherWorkspaces: { entries: 0 } }),
    );
    expect(section.textContent).toContain('Nothing links to this entry.');
    expect(within(section).queryByRole('link')).toBeNull();
  });

  it('counts links from other workspaces without naming them', async () => {
    const section = await renderSection(
      loaded({
        referrers: [],
        byModel: [],
        otherWorkspaces: {
          entries: 2,
          workspaces: [{ workspace: { key: 'blog', name: 'Blog' }, entries: 2 }],
        },
      }),
    );
    expect(section.textContent).toContain('2 published entries in other workspaces link to this.');
    expect(within(section).getByRole('listitem').textContent).toBe('Blog: 2 entries');
    expect(section.textContent).not.toContain('Nothing links');
  });

  it('shows that it is loading', async () => {
    const pending = await renderSection({ isPending: true } as unknown as UseQueryResult<EntryReferrers>);
    expect(pending.querySelector('[aria-busy="true"]')).not.toBeNull();
    // No live region: it would keep the drawer exposed under a modal opened over it.
    expect(pending.querySelector('[aria-live]')).toBeNull();
  });

  it('offers a retry when the read fails', async () => {
    const section = await renderSection({
      isPending: false,
      isError: true,
      error: new Error('down'),
      refetch: () => undefined,
    } as unknown as UseQueryResult<EntryReferrers>);
    expect(within(section).getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});
