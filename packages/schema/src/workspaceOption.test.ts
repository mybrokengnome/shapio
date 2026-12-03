import { describe, expect, it } from 'vitest';
import {
  resolveWorkspace,
  workspaceFromEnv,
  workspaceFromFlags,
  WorkspaceOptionError,
} from './workspaceOption.js';

describe('resolveWorkspace', () => {
  it('reads --workspace, else --site, and ignores blank values', () => {
    expect(workspaceFromFlags({ workspace: 'blog' })).toBe('blog');
    expect(workspaceFromFlags({ site: 'blog' })).toBe('blog');
    expect(workspaceFromFlags({ workspace: ' blog ', site: 'blog' })).toBe('blog');
    expect(workspaceFromFlags({ workspace: ' ', site: '' })).toBeUndefined();
    expect(workspaceFromFlags({})).toBeUndefined();
  });

  it('reads SHAPIO_WORKSPACE, else SHAPIO_SITE', () => {
    expect(workspaceFromEnv({ SHAPIO_WORKSPACE: 'blog' })).toBe('blog');
    expect(workspaceFromEnv({ SHAPIO_SITE: 'blog' })).toBe('blog');
    expect(workspaceFromEnv({ SHAPIO_WORKSPACE: '', SHAPIO_SITE: 'blog' })).toBe('blog');
    expect(workspaceFromEnv({})).toBeUndefined();
  });

  it('refuses two different keys within a pair', () => {
    expect(() => workspaceFromFlags({ workspace: 'a', site: 'b' })).toThrow(WorkspaceOptionError);
    expect(() => workspaceFromFlags({ workspace: 'a', site: 'b' })).toThrow(
      '--workspace "a" and --site "b" name different workspaces: set one of them',
    );
    expect(() => workspaceFromEnv({ SHAPIO_WORKSPACE: 'a', SHAPIO_SITE: 'b' })).toThrow(
      'SHAPIO_WORKSPACE "a" and SHAPIO_SITE "b" name different workspaces: set one of them',
    );
  });

  it('refuses a value that is not a workspace key, naming where it came from', () => {
    expect(() => workspaceFromFlags({ workspace: 'Marketing!' })).toThrow(
      '--workspace "Marketing!" is not a workspace key (lower case, starting with a letter)',
    );
    expect(() => workspaceFromFlags({ site: '1blog' })).toThrow('--site "1blog" is not a workspace key');
    expect(() => workspaceFromEnv({ SHAPIO_SITE: 'a b' })).toThrow(
      'SHAPIO_SITE "a b" is not a workspace key',
    );
    expect(workspaceFromFlags({ workspace: `a${'b'.repeat(62)}` })).toHaveLength(63);
    expect(() => workspaceFromFlags({ workspace: `a${'b'.repeat(63)}` })).toThrow(WorkspaceOptionError);
  });

  it('takes the flags over the environment, which it then does not check', () => {
    expect(resolveWorkspace({ site: 'blog' }, { SHAPIO_WORKSPACE: 'a', SHAPIO_SITE: 'b' })).toBe('blog');
    expect(resolveWorkspace({ site: 'blog' }, { SHAPIO_WORKSPACE: 'Not A Key' })).toBe('blog');
    expect(resolveWorkspace({}, { SHAPIO_WORKSPACE: 'shop', SHAPIO_SITE: 'shop' })).toBe('shop');
    expect(resolveWorkspace({}, {})).toBeUndefined();
  });
});
