import type { AdminEntry, MediaAsset, ShapioApiError } from '@shapio/client';
import type { ComponentDefinition, ModelDefinition } from '@shapio/schema';
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useSaveEntry } from '@/api/content';
import { isUnauthorized } from '@/api/errors';
import { refuseUnparsed } from '@/fields/form/refuseUnparsed';
import type { EntryFormStore } from '@/fields/form/store';
import { contentIssuesOf, isEditConflict } from '@/fields/helpers/apiErrors';
import { buildPatch, dirtyKeysOf, toFormValues } from '@/fields/helpers/formValues';
import { containsUnparsed } from '@/fields/helpers/unparsed';
import type { FormValues } from '@/fields/helpers/values';
import { logError, reportError } from '@/helpers/reportError';
import { useSessionStore } from '@/stores/session';

export type SaveKind = 'autosave' | 'save';
export type SaveOutcome = 'saved' | 'unchanged' | 'invalid' | 'conflict' | 'failed';
export type SaveState = {
  status: 'idle' | 'saving' | 'saved' | 'failed';
  kind: SaveKind | undefined;
  at: string | undefined;
};

type EntrySaverOptions = {
  model: ModelDefinition;
  components: ReadonlyMap<string, ComponentDefinition>;
  entryId: string;
  locale: string | null;
  store: EntryFormStore;
  /** The draft version last seen; null while this locale has no version yet. */
  versionRef: MutableRefObject<number | null>;
  onSaved: (entry: AdminEntry, kind: SaveKind) => void;
  onConflict: (error: ShapioApiError) => void;
  onAsset: (asset: MediaAsset) => void;
};

/**
 * The changed fields a save sends. Fields still holding text an editor couldn't parse are held back (only
 * autosave gets this far with them): they are left out of `sent`, so the save's result doesn't overwrite them
 * and they stay unsaved changes.
 */
const sendableChanges = (values: FormValues, baseline: FormValues) => {
  const held = new Set(Object.keys(values).filter((key) => containsUnparsed(values[key])));
  return {
    keys: dirtyKeysOf(values, baseline).filter((key) => !held.has(key)),
    sent: Object.fromEntries(Object.entries(values).filter(([key]) => !held.has(key))),
  };
};

/**
 * Saving one locale's draft. Saves run one at a time (an explicit save waits for a running autosave), so
 * every request carries the latest version and nothing races. Only changed fields are sent (the API takes
 * a patch). Autosave moves the draft without a revision and skips `required`; Save creates a revision and
 * validates everything. 422 issues land on the fields; 409 conflicts go to the conflict dialog. A save that
 * failed because the session ended runs again once it is resumed in place (the edits never left the page).
 */
export const useEntrySaver = ({
  model,
  components,
  entryId,
  locale,
  store,
  versionRef,
  onSaved,
  onConflict,
  onAsset,
}: EntrySaverOptions) => {
  const { mutateAsync } = useSaveEntry(model.apiKey);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const [state, setState] = useState<SaveState>({ status: 'idle', kind: undefined, at: undefined });
  /** The save that failed with a 401, if any: Save wins over autosave. */
  const failedSignedOut = useRef<SaveKind | undefined>(undefined);
  const latest = useRef({ onSaved, onConflict, onAsset });
  useEffect(() => {
    latest.current = { onSaved, onConflict, onAsset };
  });

  const runSave = useCallback(
    /** `retry`: offered when a save loses a lock wait to another write (409 LOCK_CONFLICT). */
    async (kind: SaveKind, retry?: () => void): Promise<SaveOutcome> => {
      if (kind === 'save' && refuseUnparsed(store)) {
        return 'invalid';
      }
      const { values, baseline } = store.getState();
      const { keys, sent } = sendableChanges(values, baseline);
      if (kind === 'autosave' && keys.length === 0) {
        return 'unchanged';
      }
      if (kind === 'save') {
        store.getState().reveal();
      }
      setState({ status: 'saving', kind, at: undefined });
      try {
        const entry = await mutateAsync({
          id: entryId,
          input: {
            ...(locale ? { locale } : {}),
            expectedVersion: versionRef.current,
            data: buildPatch(values, keys),
            ...(kind === 'autosave' ? { autosave: true } : {}),
          },
        });
        versionRef.current = entry.version;
        store
          .getState()
          .acceptSaved(sent, toFormValues(model.fields, entry.data, components, latest.current.onAsset));
        if (kind === 'save') {
          store.getState().setIssues([]);
        }
        latest.current.onSaved(entry, kind);
        setState({ status: 'saved', kind, at: entry.updatedAt });
        return 'saved';
      } catch (error) {
        setState({ status: 'failed', kind, at: undefined });
        const issues = contentIssuesOf(error);
        if (issues.length > 0) {
          store.getState().setIssues(issues);
          store.getState().reveal();
          return 'invalid';
        }
        if (isEditConflict(error)) {
          latest.current.onConflict(error);
          return 'conflict';
        }
        if (isUnauthorized(error)) {
          // The sign-in panel says what happened; the save runs again after it.
          failedSignedOut.current = failedSignedOut.current === 'save' ? 'save' : kind;
          logError(error, 'saving an entry after the session ended');
          return 'failed';
        }
        if (kind === 'save') {
          reportError(error, 'saving an entry', retry);
        } else {
          logError(error, 'autosaving an entry');
        }
        return 'failed';
      }
    },
    [mutateAsync, store, entryId, locale, versionRef, model.fields, components],
  );

  /** Runs `task` after any save in progress, so publish/restore never overlap a save. */
  const exclusive = useCallback(<T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.current.then(task);
    queue.current = next.catch(() => undefined);
    return next;
  }, []);

  const save = useCallback(
    function saveQueued(kind: SaveKind): Promise<SaveOutcome> {
      return exclusive(() => runSave(kind, () => void saveQueued('save')));
    },
    [exclusive, runSave],
  );

  const resumed = useSessionStore((session) => session.resumed);
  const latestSave = useRef(save);
  useEffect(() => {
    latestSave.current = save;
  });
  useEffect(() => {
    const kind = failedSignedOut.current;
    if (kind === undefined) {
      return;
    }
    failedSignedOut.current = undefined;
    void latestSave.current(kind);
  }, [resumed]);

  return { save, exclusive, state };
};
