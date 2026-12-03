// @vitest-environment jsdom
import '@/test/dom';
import type { EnvironmentTestResult } from '@shapio/client';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DEV, STAGING, TEST_PASSED_WITH_WARNING, TEST_VERSION_MISMATCH } from '@/test/promotionFixtures';
import { Environments } from '.';

type Mocks = {
  permissions: string[];
  list: Mock<(...args: unknown[]) => unknown>;
  test: {
    mutate: Mock<(...args: unknown[]) => unknown>;
    data: EnvironmentTestResult | undefined;
    isPending: boolean;
  };
};

const mocks = vi.hoisted<Mocks>(() => ({
  permissions: [],
  list: vi.fn(),
  test: { mutate: vi.fn(), data: undefined, isPending: false },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, params }: { children: ReactNode; params: { environmentId: string } }) => (
    <a href={`/changes/incoming/${params.environmentId}`}>{children}</a>
  ),
}));
vi.mock('@/api/auth', () => ({ useMe: () => ({ data: { globalPermissions: mocks.permissions } }) }));
vi.mock('../Header', () => ({
  Header: ({ actions }: { actions?: ReactNode }) => <header>{actions}</header>,
}));
vi.mock('./CreateSheet', () => ({ CreateSheet: () => null }));
vi.mock('./EditSheet', () => ({
  EditSheet: ({ open, environment }: { open: boolean; environment: { name: string } }) =>
    open ? <div role="dialog" aria-label={`Editing ${environment.name}`} /> : null,
}));
vi.mock('@/api/environments', () => ({
  useEnvironments: (enabled: boolean) => mocks.list(enabled),
  useTestEnvironment: () => mocks.test,
  useDeleteEnvironment: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

const loaded = (data: unknown) => ({ isPending: false, isError: false, isSuccess: true, data });

const cardOf = (name: string) => screen.getByRole('heading', { name }).closest('section') as HTMLElement;

describe('Environments page', () => {
  beforeEach(() => {
    mocks.list.mockReset().mockReturnValue(loaded([STAGING, DEV]));
    mocks.test = { mutate: vi.fn(), data: undefined, isPending: false };
  });

  it('shows a manager each environment with Incoming, Test, Edit and Delete, and never a token', () => {
    mocks.permissions = ['changes.manage', 'deployments.manage'];
    render(<Environments />);
    const staging = cardOf('Staging');
    expect(within(staging).getByText('https://staging.example.com')).toBeTruthy();
    expect(within(staging).getByText('Stored')).toBeTruthy();
    expect(within(cardOf('Dev')).getByText('From environment')).toBeTruthy();
    expect(within(cardOf('Dev')).getByText('SHAPIO_DEV_PULL_TOKEN')).toBeTruthy();
    expect(
      within(staging)
        .getByRole('link', { name: /Incoming/ })
        .getAttribute('href'),
    ).toBe(`/changes/incoming/${STAGING.id}`);
    expect(within(staging).getByRole('button', { name: 'Delete Staging' })).toBeTruthy();
    fireEvent.click(within(staging).getByRole('button', { name: 'Edit Staging' }));
    expect(screen.getByRole('dialog', { name: 'Editing Staging' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New environment' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/tok_/);
  });

  it('lets someone who manages changes but not deployments test and open Incoming only', () => {
    mocks.permissions = ['changes.manage'];
    render(<Environments />);
    const staging = cardOf('Staging');
    expect(within(staging).getByRole('button', { name: 'Test' })).toBeTruthy();
    expect(within(staging).queryByRole('button', { name: 'Edit Staging' })).toBeNull();
    expect(within(staging).queryByRole('button', { name: 'Delete Staging' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New environment' })).toBeNull();
  });

  it('requests nothing for someone who may not manage changes', () => {
    mocks.permissions = ['deployments.manage'];
    render(<Environments />);
    expect(mocks.list).toHaveBeenLastCalledWith(false);
    expect(screen.getByText("You don't have access to this")).toBeTruthy();
  });

  it('runs a test and shows each check, with the warning for a token that can do more', () => {
    mocks.permissions = ['changes.manage'];
    mocks.test.data = TEST_PASSED_WITH_WARNING;
    render(<Environments />);
    const staging = cardOf('Staging');
    fireEvent.click(within(staging).getByRole('button', { name: 'Test' }));
    expect(mocks.test.mutate).toHaveBeenCalledWith(STAGING.id);
    expect(within(staging).getAllByText('Ready to pull, with a warning').length).toBeGreaterThan(0);
    expect(within(staging).getByText('Token limited to pulling: check this')).toBeTruthy();
    expect(within(staging).getByText('Shapio 0.10.0, workspace Main (main), snapshot 118.')).toBeTruthy();
  });

  it('shows the version mismatch in the server words', () => {
    mocks.permissions = ['changes.manage'];
    mocks.test.data = TEST_VERSION_MISMATCH;
    render(<Environments />);
    const staging = cardOf('Staging');
    expect(within(staging).getAllByText("Can't pull from it yet").length).toBeGreaterThan(0);
    expect(within(staging).getByText('Same Shapio version: failed')).toBeTruthy();
    expect(
      within(staging).getByText(/The upstream runs Shapio 0\.11\.1; this instance runs 0\.10\.0\./),
    ).toBeTruthy();
  });
});
