// @vitest-environment jsdom
import '@/test/dom';
import type { SchemaVersionsResponse } from '@shapio/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { queryKeys } from '@/api/queryKeys';
import { SchemaVersionsTable } from '.';

const RECENT = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

const RESPONSE: SchemaVersionsResponse = {
  tracking: true,
  principals: [],
  currentVersion: 7,
  retentionDays: 90,
  versions: [
    {
      schemaVersion: 7,
      current: true,
      lastReadAt: RECENT,
      readers: [{ principalKey: 'anonymous', pinned: false, reads: 3, lastReadAt: RECENT }],
    },
    {
      schemaVersion: 3,
      current: false,
      lastReadAt: RECENT,
      readers: [
        { principalKey: 'token:a', tokenName: 'Website', pinned: true, reads: 1204, lastReadAt: RECENT },
        { principalKey: 'token:gone', pinned: false, reads: 1, lastReadAt: RECENT },
        { principalKey: 'token:b', tokenName: 'Kiosk', pinned: true, reads: 0, lastReadAt: null },
      ],
    },
  ],
};

const renderWith = (response: SchemaVersionsResponse) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(queryKeys.develop.usage.schemaVersions, response);
  const rootRoute = createRootRoute({ component: Outlet });
  const liveRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: SchemaVersionsTable,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([liveRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
};

describe('Live → Schema versions in use', () => {
  it('lists each version with its clients, their requests and pins, and marks the current one', async () => {
    renderWith(RESPONSE);
    const region = await screen.findByRole('region', { name: 'Schema versions in use' });
    const rows = within(region).getAllByRole('row').slice(1);
    expect(rows.map((row) => row.getAttribute('data-schema-version'))).toEqual(['7', '3']);
    expect(within(rows[0]!).getByText('Current')).toBeTruthy();
    expect(within(rows[0]!).getByText('Anonymous')).toBeTruthy();
    expect(within(rows[1]!).queryByText('Current')).toBeNull();
    expect(within(rows[1]!).getByRole('link', { name: 'Website' }).getAttribute('href')).toBe(
      '/settings/api-tokens',
    );
    expect(rows[1]!.textContent).toContain('1,204 requests');
    expect(rows[1]!.textContent).toContain('1 request ·');
    expect(within(rows[1]!).getByText('Deleted token')).toBeTruthy();
    expect(within(rows[1]!).getAllByText('Pinned')).toHaveLength(2);
    expect(within(rows[1]!).getByText('Not requested yet')).toBeTruthy();
  });

  it('explains what is listed behind the info button', async () => {
    renderWith(RESPONSE);
    await userEvent.click(await screen.findByRole('button', { name: 'More about Schema versions in use' }));
    expect(
      (await screen.findAllByText(/Versions not listed were not requested in the last 90 days/)).length,
    ).toBeGreaterThan(0);
  });

  it('says when nothing named a version, and when tracking is off', async () => {
    renderWith({ ...RESPONSE, tracking: false, versions: [] });
    expect(await screen.findByText('No request named a schema version in the last 90 days')).toBeTruthy();
    expect(screen.getByText(/Usage tracking is off on this server/)).toBeTruthy();
  });
});
