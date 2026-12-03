import { describe, expect, it } from 'vitest';
import { isValidEventPattern, matchesEvent } from './catalog.js';

describe('webhook event catalog', () => {
  it('accepts catalog events and group wildcards only', () => {
    expect(isValidEventPattern('entry.published')).toBe(true);
    expect(isValidEventPattern('media.*')).toBe(true);
    expect(isValidEventPattern('deployment.deployed')).toBe(true);
    expect(isValidEventPattern('change_set.*')).toBe(true);
    expect(isValidEventPattern('*')).toBe(false);
    expect(isValidEventPattern('entry.nope')).toBe(false);
    expect(isValidEventPattern('nope.*')).toBe(false);
  });

  it('matches exact names and group patterns', () => {
    expect(matchesEvent(['entry.*'], 'entry.published')).toBe(true);
    expect(matchesEvent(['entry.published'], 'entry.unpublished')).toBe(false);
    expect(matchesEvent(['schema.*', 'media.created'], 'media.created')).toBe(true);
    expect(matchesEvent(['entry.*'], 'entryx.published')).toBe(false);
  });

  it('offers the shared entries event, alone and as a group', () => {
    expect(isValidEventPattern('shared_entries.changed')).toBe(true);
    expect(isValidEventPattern('shared_entries.*')).toBe(true);
    expect(matchesEvent(['shared_entries.*'], 'shared_entries.changed')).toBe(true);
  });
});
