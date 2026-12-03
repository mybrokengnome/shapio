import { ShapioApiError } from '@shapio/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '@/app/i18n';
import { reportError } from './reportError';

const mocks = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: mocks.error } }));

const lockConflict = () =>
  new ShapioApiError(409, {
    error: { code: 'LOCK_CONFLICT', message: 'Someone else was saving at the same time. Try again.' },
  });

beforeEach(() => {
  mocks.error.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

beforeAll(async () => {
  await initI18n();
});

describe('reportError', () => {
  it('offers to try a write again when it lost a lock wait', () => {
    const retry = vi.fn();
    reportError(lockConflict(), 'saving an entry', retry);
    const [message, options] = mocks.error.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(message).toBe('Someone else was saving at the same moment. Nothing was saved, so try again.');
    expect(options.action.label).toBe('Try again');
    options.action.onClick();
    expect(retry).toHaveBeenCalledOnce();
  });

  it('offers no retry for other failures', () => {
    reportError(
      new ShapioApiError(400, { error: { code: 'BAD', message: 'Nope.' } }),
      'saving an entry',
      vi.fn(),
    );
    expect(mocks.error.mock.calls[0]?.[1]).not.toHaveProperty('action');
  });
});
