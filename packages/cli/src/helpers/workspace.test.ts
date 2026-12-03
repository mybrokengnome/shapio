import { describe, expect, it } from 'vitest';
import { UsageError } from './usageError.js';
import { resolveWorkspace, workspaceFromEnv, workspaceFromFlags } from './workspace.js';

// The parsing itself is @shapio/schema's (workspaceOption.test.ts); the CLI reports a refusal as a usage error.
describe('resolveWorkspace', () => {
  it('reads the flags, else the environment', () => {
    expect(workspaceFromFlags({ site: 'blog' })).toBe('blog');
    expect(workspaceFromEnv({ SHAPIO_WORKSPACE: 'blog' })).toBe('blog');
    expect(resolveWorkspace({ workspace: 'blog' }, { SHAPIO_WORKSPACE: 'shop' })).toBe('blog');
    expect(resolveWorkspace({}, {})).toBeUndefined();
  });

  it('refuses two different keys within a pair, or a value that is not a workspace key, as a usage error', () => {
    expect(() => workspaceFromFlags({ workspace: 'a', site: 'b' })).toThrow(UsageError);
    expect(() => workspaceFromEnv({ SHAPIO_WORKSPACE: 'a', SHAPIO_SITE: 'b' })).toThrow(
      'SHAPIO_WORKSPACE "a" and SHAPIO_SITE "b" name different workspaces: set one of them',
    );
    expect(() => resolveWorkspace({ workspace: 'Not A Key' }, {})).toThrow(UsageError);
  });
});
