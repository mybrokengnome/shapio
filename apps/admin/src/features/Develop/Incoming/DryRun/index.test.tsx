// @vitest-environment jsdom
import '@/test/dom';
import type { PromotionDryRun } from '@shapio/client';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DIFFERING_DEPENDENCY, HOME_ID, SPRING_PLAN, STAGING } from '@/test/promotionFixtures';
import { DryRun } from '.';

type Mocks = {
  plan: PromotionDryRun | undefined;
  dryRun: Mock<(...args: unknown[]) => unknown>;
  pull: {
    mutate: Mock<(...args: unknown[]) => unknown>;
    isPending: boolean;
    error: unknown;
    reset: () => void;
  };
};

const mocks = vi.hoisted<Mocks>(() => ({
  plan: undefined,
  dryRun: vi.fn(),
  pull: { mutate: vi.fn(), isPending: false, error: null, reset: vi.fn() },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/changes/set">{children}</a>,
}));
vi.mock('@/api/environments', () => ({
  usePromotionDryRun: (...args: unknown[]) => (
    mocks.dryRun(...args),
    {
      isPending: false,
      isError: false,
      isSuccess: true,
      isFetching: false,
      data: mocks.plan,
      refetch: vi.fn(),
    }
  ),
}));
vi.mock('@/api/promotions', () => ({ usePullChangeSet: () => mocks.pull }));
vi.mock('@/features/Models/hooks/useDefinitionName', () => ({
  useDefinitionName: () => ({ definitionName: () => undefined }),
}));

const SPRING_ID = SPRING_PLAN.upstream.changeSet.id;

const renderDryRun = (plan: PromotionDryRun) => {
  mocks.plan = plan;
  render(<DryRun environmentId={STAGING.id} changeSetId={plan.upstream.changeSet.id} onClose={vi.fn()} />);
};

const pullButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Pull' });

describe('dry run', () => {
  beforeEach(() => {
    mocks.pull = { mutate: vi.fn(), isPending: false, error: null, reset: vi.fn() };
    mocks.dryRun = vi.fn();
  });

  it('shows definitions with their changes, entries with their diff, the draft kept here, and what shipping will ask', () => {
    renderDryRun(SPRING_PLAN);
    expect(screen.getByRole('region', { name: 'Dry run: “Spring launch”' })).toBeTruthy();
    const article = screen.getByRole('region', { name: 'Article' });
    expect(within(article).getByRole('list', { name: /Article/ }).textContent).toContain('Hero image');
    expect(screen.getByRole('region', { name: 'homepage' })).toBeTruthy();
    expect(screen.getByText('Already here')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'We are launching' })).toBeTruthy();
    // The plan names no title for this one: the card names the entry by its ID.
    const home = screen.getByRole('region', { name: HOME_ID });
    expect(within(home).getByRole('columnheader', { name: 'On this workspace' })).toBeTruthy();
    expect(within(home).getByText('Welcome, winter visitors')).toBeTruthy();
    expect(within(home).getByText(/They stay as a draft after shipping/)).toBeTruthy();
    expect(screen.getByText('Confirm a breaking change to the API')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Article tags' })).toBeTruthy();
  });

  it('holds the pull until the entry edited here is chosen to overwrite, then sends that choice', () => {
    renderDryRun(SPRING_PLAN);
    expect(pullButton().disabled).toBe(true);
    expect(screen.getByText(/1 entry was published on this workspace since/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Overwrite on this workspace' }));
    expect(pullButton().disabled).toBe(false);
    expect(screen.getByText(/Overwrites 1 entry changed on this workspace\./)).toBeTruthy();
    const overwrite = [{ entryId: HOME_ID, locale: 'en', targetPin: `pin:${'b'.repeat(64)}` }];
    // The choice runs the dry run again with it.
    expect(mocks.dryRun).toHaveBeenLastCalledWith(STAGING.id, SPRING_PLAN.upstream.changeSet.id, overwrite);
    fireEvent.click(pullButton());
    expect(mocks.pull.mutate).toHaveBeenCalledWith(
      {
        environmentId: STAGING.id,
        changeSetId: SPRING_PLAN.upstream.changeSet.id,
        overwrite,
      },
      expect.anything(),
    );
  });

  it('offers the upstream version of a definition the entries need that differs here, and sends it', () => {
    renderDryRun({ ...SPRING_PLAN, definitions: [DIFFERING_DEPENDENCY], entries: [] });
    const article = screen.getByRole('region', { name: 'Article' });
    expect(within(article).getByText(/This workspace's version is different/)).toBeTruthy();
    expect(within(article).getByText(/Needed by this set's entries/)).toBeTruthy();
    // The diff shows what taking the upstream's version changes here.
    expect(within(article).getByRole('list', { name: /Article/ }).textContent).toContain('Hero image');
    expect(pullButton().disabled).toBe(true);
    fireEvent.click(within(article).getByRole('checkbox', { name: "Use the upstream's version" }));
    expect(pullButton().disabled).toBe(false);
    expect(screen.getByText(/Replaces 1 definition with the upstream's version\./)).toBeTruthy();
    fireEvent.click(pullButton());
    expect(mocks.pull.mutate).toHaveBeenCalledWith(
      {
        environmentId: STAGING.id,
        changeSetId: SPRING_PLAN.upstream.changeSet.id,
        overwrite: [{ definitionId: DIFFERING_DEPENDENCY.id, targetPin: DIFFERING_DEPENDENCY.targetPin }],
      },
      expect.anything(),
    );
  });

  it('lists refused rights and conflicts that only this workspace can fix, and keeps Pull off', () => {
    renderDryRun({
      ...SPRING_PLAN,
      entries: [
        { ...SPRING_PLAN.entries[1]!, reason: 'localeMissing', detail: 'the locale fr does not exist here' },
        { ...SPRING_PLAN.entries[0]!, status: 'conflict', reason: 'somethingNew' },
      ],
      media: {
        ...SPRING_PLAN.media,
        conflicts: [{ assetId: SPRING_PLAN.media.files[0]!.assetId, reason: 'checksum', detail: null }],
      },
      permissions: {
        refused: [
          {
            kind: 'schema',
            id: null,
            apiKey: 'seo',
            action: 'sharedSchemaManage',
            message: 'Change the shared schema',
          },
        ],
      },
    });
    expect(screen.getByText("Your role can't pull this set")).toBeTruthy();
    expect(screen.getByText('Change the shared schema')).toBeTruthy();
    expect(screen.getByText('the locale fr does not exist here')).toBeTruthy();
    // A reason this admin doesn't know yet still reads as a conflict.
    expect(screen.getByText("It can't be applied to this workspace as it is.")).toBeTruthy();
    expect(screen.getByText('2 entry conflicts')).toBeTruthy();
    expect(screen.getByText('hero.jpg: a file with the same ID has different content here.')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Overwrite on this workspace' })).toBeNull();
    expect(pullButton().disabled).toBe(true);
  });

  it('says the set is already pulled, links it, and keeps Pull off', () => {
    renderDryRun({ ...SPRING_PLAN, alreadyPulled: { changeSetId: 'arrived-set', status: 'open' } });
    expect(screen.getByText('Already pulled')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open change set' })).toBeTruthy();
    expect(pullButton().disabled).toBe(true);
  });

  it('counts entries of types the caller cannot read in full, without a card or a choice for them', () => {
    const hidden = {
      ...SPRING_PLAN.entries[0]!,
      status: 'restricted' as const,
      title: null,
      targetPin: null,
      fields: [],
    };
    renderDryRun({
      ...SPRING_PLAN,
      entries: [hidden],
      permissions: {
        refused: [{ kind: 'model', id: null, apiKey: null, action: 'read', message: 'Server text' }],
      },
    });
    expect(screen.getByText("1 entry of a type you can't read in full")).toBeTruthy();
    expect(
      screen.getByText('Pulling needs read access to every field of every entry this set touches here.'),
    ).toBeTruthy();
    expect(screen.queryByRole('region', { name: hidden.entryId })).toBeNull();
    expect(pullButton().disabled).toBe(true);
  });

  it('says when a choice is out of date, and running again drops it from the request', () => {
    mocks.plan = SPRING_PLAN;
    const dryRun = <DryRun environmentId={STAGING.id} changeSetId={SPRING_ID} onClose={vi.fn()} />;
    const { rerender } = render(dryRun);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Overwrite on this workspace' }));
    expect(mocks.dryRun).toHaveBeenLastCalledWith(STAGING.id, SPRING_ID, [
      { entryId: HOME_ID, locale: 'en', targetPin: `pin:${'b'.repeat(64)}` },
    ]);
    // The answer to that request calls the choice out of date (the entry changed here since).
    mocks.plan = { ...SPRING_PLAN, entries: [{ ...SPRING_PLAN.entries[1]!, reason: 'staleOverwrite' }] };
    rerender(<DryRun environmentId={STAGING.id} changeSetId={SPRING_ID} onClose={vi.fn()} />);
    const home = screen.getByRole('region', { name: HOME_ID });
    expect(within(home).getByText('This changed since the dry run. Run it again.')).toBeTruthy();
    expect(pullButton().disabled).toBe(true);
    fireEvent.click(within(home).getByRole('button', { name: 'Run again' }));
    expect(mocks.dryRun).toHaveBeenLastCalledWith(STAGING.id, SPRING_ID, []);
  });
});
