// @vitest-environment jsdom
import '@/test/dom';
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ResetLink } from '.';

const LINK = {
  email: 'ada@example.com',
  resetUrl: 'https://cms.example.com/admin/reset-password#token=abc',
  expiresAt: '2026-12-16T13:00:00.000Z',
};

/** Inside a real router, since the reveal guards leaving the page. */
const renderInRouter = (onDismiss: () => void) => {
  const rootRoute = createRootRoute({ component: Outlet });
  const usersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: () => <ResetLink link={LINK} onDismiss={onDismiss} />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([usersRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(<RouterProvider router={router} />);
};

describe('ResetLink', () => {
  it('shows the link once for the named user, with focus on Copy, until dismissed', async () => {
    const onDismiss = vi.fn();
    renderInRouter(onDismiss);
    const region = await screen.findByRole('region', { name: 'Password reset link for ada@example.com' });
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Reset link' });
    expect(region.contains(field)).toBe(true);
    expect(field.value).toBe(LINK.resetUrl);
    expect(region.textContent).toContain('It works once');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy' })));
    await userEvent.click(screen.getByRole('button', { name: "I've copied it" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});
