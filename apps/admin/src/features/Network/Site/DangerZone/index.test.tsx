// @vitest-environment jsdom
import '@/test/dom';
import { ShapioApiError, type Site } from '@shapio/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DangerZone } from '.';

const mocks = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock('@/api/client', () => ({ adminApi: { sites: { remove: mocks.remove } } }));
vi.mock('@/api/csrf', () => ({ withCsrf: <T,>(run: () => Promise<T>) => run() }));
vi.mock('@/app/currentSite', () => ({ currentSite: () => ({ key: 'default' }) }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));

const MAIN = { id: 'site-main', key: 'main', name: 'Main' } as Site;

describe('deleting a workspace', () => {
  it('explains that a home workspace of shared entries cannot be deleted until they move or stop sharing', async () => {
    const user = userEvent.setup();
    mocks.remove.mockRejectedValue(
      new ShapioApiError(409, { error: { code: 'SITE_NOT_EMPTY', message: 'Workspace is not empty.' } }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
        <DangerZone site={MAIN} />
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Delete workspace' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    const message = await screen.findByText(/is the home workspace of shared entries/);
    expect(message.textContent).toContain(
      'give those shared entries another home or let each workspace have its own, first.',
    );
    expect(mocks.remove).toHaveBeenCalledWith(MAIN.id);
  });
});
