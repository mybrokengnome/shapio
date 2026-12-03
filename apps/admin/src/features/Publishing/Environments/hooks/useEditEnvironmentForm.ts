import { zodResolver } from '@hookform/resolvers/zod';
import type { Environment } from '@shapio/client';
import { useEffect, useMemo } from 'react';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useUpdateEnvironment } from '@/api/environments';
import { isConflict } from '@/api/errors';
import { queryKeys } from '@/api/queryKeys';
import { settle } from '@/helpers/settle';
import { useConflictReload } from '../../hooks/useConflictReload';
import {
  environmentSchema,
  toEnvironmentValues,
  toUpdateEnvironmentInput,
  type EnvironmentFormValues,
} from '../helpers/environmentForm';
import { isTokenRefusal, tokenRefusalMessage } from '../helpers/tokenRefusal';

const editSchema = environmentSchema('edit');

/**
 * Edits the version of an environment on screen. The form starts from it on every open and again when a
 * newer version arrives (someone else saved first: the save answered 409, the list reloaded, and `conflicted`
 * says so). Saves send only what changed and the version they started from.
 */
export const useEditEnvironmentForm = (environment: Environment, open: boolean, onSaved: () => void) => {
  const { t } = useTranslation();
  const update = useUpdateEnvironment();
  const conflict = useConflictReload(queryKeys.environments.list);
  // Keyed by value, so a list refetch that returns the same environment doesn't reset the form mid-edit.
  const initialKey = JSON.stringify(toEnvironmentValues(environment));
  const initial = useMemo(() => JSON.parse(initialKey) as EnvironmentFormValues, [initialKey]);
  const form = useForm<EnvironmentFormValues>({ resolver: zodResolver(editSchema), defaultValues: initial });
  const { reset } = form;
  const resetUpdate = update.reset;
  const { clearConflict } = conflict;
  useEffect(() => {
    if (open) {
      reset(initial);
      resetUpdate();
    }
  }, [open, initial, reset, resetUpdate]);
  useEffect(() => {
    if (!open) {
      clearConflict();
    }
  }, [open, clearConflict]);
  const onSubmit = form.handleSubmit(async (values) => {
    conflict.clearConflict();
    const saved = await settle(
      update.mutateAsync(
        { id: environment.id, input: toUpdateEnvironmentInput(values, initial, environment.version) },
        { onError: conflict.onSaveError },
      ),
    );
    if (saved.ok) {
      toast.success(t('publishing.environments.saved'));
      onSaved();
    } else if (isTokenRefusal(saved.error)) {
      form.setError('secrets.token', { type: 'server', message: tokenRefusalMessage(saved.error) });
    }
  });
  return {
    form,
    onSubmit,
    update,
    conflicted: conflict.conflicted,
    error: isConflict(update.error) || isTokenRefusal(update.error) ? undefined : update.error,
  };
};
