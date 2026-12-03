// @vitest-environment jsdom
import '@/test/dom';
import { ShapioApiError } from '@shapio/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { queryKeys } from '@/api/queryKeys';
import { SaveError } from '.';

vi.mock('@/api/client', () => ({ adminApi: { auth: { me: vi.fn() } }, apiClient: { request: vi.fn() } }));

const renderError = (error: unknown) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.me, { sites: [{ id: 's1', key: 'blog', name: 'Blog', isPrimary: false }] });
  return render(
    <QueryClientProvider client={client}>
      <SaveError error={error} />
    </QueryClientProvider>,
  );
};

describe('saving a content type across a home boundary', () => {
  it('counts the entries in other workspaces that hold the move back', () => {
    renderError(
      new ShapioApiError(409, {
        error: {
          code: 'HOME_IN_USE',
          message: 'Other workspaces still have 2 entries of this content type.',
          details: {
            reason: 'entriesElsewhere',
            entries: 2,
            sites: [{ siteId: 's1', key: 'blog', entries: 2 }],
          },
        },
      }),
    );
    expect(screen.getByText(/Other workspaces still have 2 entries of this type/)).toBeTruthy();
    expect(screen.getByRole('listitem').textContent).toBe('Blog: 2 entries');
  });

  it("shows the server's reason when the admin may not change where the entries live", () => {
    const message =
      'You need permission to read and publish this content type in its home workspace to change where its entries live.';
    renderError(new ShapioApiError(403, { error: { code: 'HOME_FORBIDDEN', message } }));
    expect(screen.getByText(message)).toBeTruthy();
  });
});
