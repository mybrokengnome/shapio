// @vitest-environment jsdom
import '@/test/dom';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ARRIVED_FROM } from '@/test/promotionFixtures';
import { Pulled } from '.';

const CREATED_AT = '2026-12-02T09:58:00.000Z';

describe('pulled banner', () => {
  it('shows nothing on a set no pull created', () => {
    const { container } = render(
      <Pulled set={{ promotedFrom: null, createdAt: CREATED_AT, stagedMediaBytes: null }} />,
    );
    expect(container.textContent).toBe('');
  });

  it('names the environment, the upstream workspace, set and snapshot, and lists the chain from the origin', () => {
    render(<Pulled set={{ promotedFrom: ARRIVED_FROM, createdAt: CREATED_AT, stagedMediaBytes: null }} />);
    const banner = screen.getByRole('status');
    expect(banner.textContent).toContain('Pulled from Staging, workspace main');
    expect(banner.textContent).toContain('“Spring launch”, shipped there as snapshot 121.');
    const chain = screen.getByRole('list', { name: 'Where it came from' });
    expect(chain.textContent).toContain(
      'Origin: dev.example.com, workspace main: “Spring launch”, snapshot 57',
    );
    expect(chain.textContent).toContain('Then: Staging, workspace main: “Spring launch”, snapshot 121');
  });

  it('says how much of the copied files the set holds until it ships', () => {
    render(<Pulled set={{ promotedFrom: ARRIVED_FROM, createdAt: CREATED_AT, stagedMediaBytes: 2000 }} />);
    expect(screen.getByRole('status').textContent).toMatch(/It holds 2 kB of copied files until it ships\./);
  });

  it('lists no chain when the set came straight from its origin, whose hop names the environment', () => {
    const direct = { ...ARRIVED_FROM, origin: ARRIVED_FROM.via[0]!, via: [] };
    render(<Pulled set={{ promotedFrom: direct, createdAt: CREATED_AT, stagedMediaBytes: null }} />);
    expect(screen.getByRole('status').textContent).toContain('Pulled from Staging, workspace main');
    expect(screen.queryByRole('list', { name: 'Where it came from' })).toBeNull();
  });
});
