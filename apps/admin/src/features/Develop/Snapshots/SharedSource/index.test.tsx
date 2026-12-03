// @vitest-environment jsdom
import '@/test/dom';
import type { Snapshot } from '@shapio/client';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SharedSource } from '.';

const MAIN = { id: 'h1', key: 'main', name: 'Main', snapshot: 12 };
const DOCS = { id: 'h2', key: 'docs', name: 'Docs', snapshot: 4 };

const row = (source: Snapshot['source'], homes: unknown[]) =>
  ({ seq: 3, source, homes }) as unknown as Snapshot;

describe('SharedSource', () => {
  it('names the home whose shared entries changed', () => {
    render(<SharedSource snapshot={row('shared', [MAIN])} />);
    expect(screen.getByText('Shared entries from Main (snapshot 12) changed')).toBeTruthy();
  });

  it('names every home a number reads, and a deleted one plainly', () => {
    render(
      <SharedSource
        snapshot={row('publish', [MAIN, DOCS, { id: 'h3', key: null, name: null, snapshot: 2 }])}
      />,
    );
    expect(
      screen.getByText(
        'Reads shared entries from Main (snapshot 12), Docs (snapshot 4), and a deleted workspace (snapshot 2)',
      ),
    ).toBeTruthy();
  });

  it('shows nothing on a number without homes', () => {
    const { container } = render(<SharedSource snapshot={row('publish', [])} />);
    expect(container.textContent).toBe('');
  });
});
