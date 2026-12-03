import { AsyncLocalStorage } from 'node:async_hooks';
import type { Transaction } from 'kysely';
import type { ContentData } from '../db/contentData.js';
import type { DB } from '../db/types.js';
import type { Principal } from '../permissions/types.js';
import type { SiteRef } from '../services/actorContext.js';
import type { ContentModel } from './model.js';

/**
 * Lifecycle hook points (ADR 0009). The content services call every hook point inside the owning
 * transaction; a hook that throws aborts the write. This registry is the engine only: the extension
 * runtime (extensions/hooks.ts) registers project hooks on it, running `before*` hooks right here in the
 * transaction and turning `after*` hook points into an outbox event, so project `after*` hooks run after
 * commit as jobs and can never roll the write back.
 */
export const BEFORE_EVENTS = ['beforeCreate', 'beforeUpdate', 'beforePublish', 'beforeDelete'] as const;
export const AFTER_EVENTS = ['afterCreate', 'afterUpdate', 'afterPublish', 'afterDelete'] as const;
export const LIFECYCLE_EVENTS = [...BEFORE_EVENTS, ...AFTER_EVENTS] as const;

export type BeforeEvent = (typeof BEFORE_EVENTS)[number];
export type AfterEvent = (typeof AFTER_EVENTS)[number];
export type LifecycleEvent = BeforeEvent | AfterEvent;

/** The state of the entry the hook is about: its draft, its published head, or a deleted entry. */
export type LifecycleEntryState = 'draft' | 'published' | 'deleted';

export type LifecycleContext = {
  trx: Transaction<DB>;
  /** The site the entry belongs to (sites plan §H; ADR 0009 note). */
  site: SiteRef;
  model: ContentModel;
  entryId: string;
  locale: string | null;
  /** The document in storage form (keyed by field IDs); absent for deletes. */
  data?: Readonly<ContentData>;
  /** The document before the change (the previous draft, or the live version being replaced). */
  before?: Readonly<ContentData>;
  actor: Principal;
};

export type LifecycleHook = (context: LifecycleContext) => Promise<void> | void;

/**
 * `dispatcher`: the hook only hands the event to other hooks (the extension runtime's project hooks) and calls
 * `markBeforeHookRan` itself when one of those runs; any other `before*` hook counts as run whenever it is called.
 */
export type HookOptions = { dispatcher?: boolean };

export type ContentHooks = {
  on: (event: LifecycleEvent, hook: LifecycleHook, options?: HookOptions) => () => void;
  run: (event: LifecycleEvent, context: LifecycleContext) => Promise<void>;
};

export const ENTRY_STATE_BY_EVENT: Readonly<Record<LifecycleEvent, LifecycleEntryState>> = {
  beforeCreate: 'draft',
  afterCreate: 'draft',
  beforeUpdate: 'draft',
  afterUpdate: 'draft',
  beforePublish: 'published',
  afterPublish: 'published',
  beforeDelete: 'deleted',
  afterDelete: 'deleted',
};

/** What the content write running in this async context has done so far (`runEntryWrite`). */
type WriteAttempt = { beforeHookRan: boolean };
const writeAttempts = new AsyncLocalStorage<WriteAttempt>();

/**
 * Runs one attempt of a content write and reports whether a `before*` hook ran in it. Such a hook is project
 * code that may act outside the transaction, so a write it ran in is never run again (`runEntryWrite`).
 */
export const trackWriteAttempt = async <T>(
  attempt: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown; beforeHookRan: boolean }> => {
  const state: WriteAttempt = { beforeHookRan: false };
  try {
    return { ok: true, value: await writeAttempts.run(state, attempt) };
  } catch (error) {
    return { ok: false, error, beforeHookRan: state.beforeHookRan };
  }
};

const BEFORE_EVENT_SET: ReadonlySet<LifecycleEvent> = new Set(BEFORE_EVENTS);

/** Records that a `before*` hook with possible effects outside the transaction ran in this write attempt. */
export const markBeforeHookRan = () => {
  const attempt = writeAttempts.getStore();
  if (attempt) {
    attempt.beforeHookRan = true;
  }
};

type Registered = { hook: LifecycleHook; dispatcher: boolean };

export const createContentHooks = (): ContentHooks => {
  const hooks = new Map<LifecycleEvent, Registered[]>();
  return {
    on: (event, hook, options) => {
      const entry = { hook, dispatcher: options?.dispatcher ?? false };
      hooks.set(event, [...(hooks.get(event) ?? []), entry]);
      return () =>
        hooks.set(
          event,
          (hooks.get(event) ?? []).filter((candidate) => candidate !== entry),
        );
    },
    run: async (event, context) => {
      for (const { hook, dispatcher } of hooks.get(event) ?? []) {
        if (!dispatcher && BEFORE_EVENT_SET.has(event)) {
          markBeforeHookRan();
        }
        await hook(context);
      }
    },
  };
};
