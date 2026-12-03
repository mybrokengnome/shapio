import { describe, expect, it } from 'vitest';
import {
  createContentHooks,
  markBeforeHookRan,
  trackWriteAttempt,
  type LifecycleContext,
  type LifecycleEvent,
} from './hooks.js';

const context = {} as LifecycleContext;

/** Whether a failed write attempt that ran `event` on `hooks` reports a `before*` hook as run. */
const reported = async (
  setUp: (hooks: ReturnType<typeof createContentHooks>) => void,
  event: LifecycleEvent,
) => {
  const hooks = createContentHooks();
  setUp(hooks);
  const outcome = await trackWriteAttempt(async () => {
    await hooks.run(event, context);
    throw new Error('rolled back');
  });
  return outcome.ok ? undefined : outcome.beforeHookRan;
};

describe('write attempts and before hooks', () => {
  it('counts a before hook as run when it is called, and an after hook never', async () => {
    expect(await reported((hooks) => hooks.on('beforeUpdate', () => undefined), 'beforeUpdate')).toBe(true);
    expect(await reported((hooks) => hooks.on('afterUpdate', () => undefined), 'afterUpdate')).toBe(false);
    expect(await reported(() => undefined, 'beforeUpdate')).toBe(false);
  });

  it('counts a dispatcher only when it reports that a hook it dispatches to ran', async () => {
    const idle = (hooks: ReturnType<typeof createContentHooks>) =>
      hooks.on('beforePublish', () => undefined, { dispatcher: true });
    expect(await reported(idle, 'beforePublish')).toBe(false);
    const busy = (hooks: ReturnType<typeof createContentHooks>) =>
      hooks.on('beforePublish', () => markBeforeHookRan(), { dispatcher: true });
    expect(await reported(busy, 'beforePublish')).toBe(true);
  });
});
