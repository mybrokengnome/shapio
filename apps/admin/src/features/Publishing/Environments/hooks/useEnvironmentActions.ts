import type { Environment } from '@shapio/client';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useDeleteEnvironment, useTestEnvironment } from '@/api/environments';

/** Test an environment (the result is shown on its card) and delete it (a promise, for its confirmation). */
export const useEnvironmentActions = (environment: Pick<Environment, 'id' | 'name'>) => {
  const { t } = useTranslation();
  const test = useTestEnvironment();
  const remove = useDeleteEnvironment();
  return {
    testResult: test.data,
    testing: test.isPending,
    runTest: () => test.mutate(environment.id),
    remove: () =>
      remove.mutateAsync(environment.id, {
        onSuccess: () => toast.success(t('publishing.environments.deleted', { name: environment.name })),
      }),
  };
};
