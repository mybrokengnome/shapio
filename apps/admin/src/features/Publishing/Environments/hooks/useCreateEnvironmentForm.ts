import { zodResolver } from '@hookform/resolvers/zod';
import type { Environment } from '@shapio/client';
import { useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useCreateEnvironment } from '@/api/environments';
import { settle } from '@/helpers/settle';
import { useResetOnOpen } from '../../hooks/useResetOnOpen';
import {
  EMPTY_ENVIRONMENT,
  environmentSchema,
  toCreateEnvironmentInput,
  type EnvironmentFormValues,
} from '../helpers/environmentForm';
import { isTokenRefusal, tokenRefusalMessage } from '../helpers/tokenRefusal';

const createSchema = environmentSchema('create');

/**
 * The New environment sheet's form: starts empty on every open; a failure stays in the sheet (a refused token
 * variable under the token field, anything else above the buttons).
 */
export const useCreateEnvironmentForm = (open: boolean, onCreated: (environment: Environment) => void) => {
  const { t } = useTranslation();
  const createEnvironment = useCreateEnvironment();
  const form = useForm<EnvironmentFormValues>({
    resolver: zodResolver(createSchema),
    defaultValues: EMPTY_ENVIRONMENT,
  });
  useResetOnOpen(open, form.reset, EMPTY_ENVIRONMENT, createEnvironment.reset);
  const onSubmit = form.handleSubmit(async (values) => {
    const created = await settle(createEnvironment.mutateAsync(toCreateEnvironmentInput(values)));
    if (created.ok) {
      form.reset(EMPTY_ENVIRONMENT);
      toast.success(t('publishing.environments.created', { name: created.value.name }));
      onCreated(created.value);
    } else if (isTokenRefusal(created.error)) {
      form.setError('secrets.token', { type: 'server', message: tokenRefusalMessage(created.error) });
    }
  });
  const error = isTokenRefusal(createEnvironment.error) ? null : createEnvironment.error;
  return { form, onSubmit, createEnvironment, error };
};
