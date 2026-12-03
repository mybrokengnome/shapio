import type { Environment } from '@shapio/client';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { FormError } from '@/components/FormError';
import { FormSheet } from '@/components/FormSheet';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Form } from '../Form';
import { useEditEnvironmentForm } from '../hooks/useEditEnvironmentForm';

type EditSheetProps = {
  environment: Environment;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/** Edits an environment in a sheet; a version someone else saved meanwhile is loaded and said so. */
export const EditSheet = ({ environment, open, onOpenChange }: EditSheetProps) => {
  const { t } = useTranslation();
  const { form, onSubmit, update, conflicted, error } = useEditEnvironmentForm(environment, open, () =>
    onOpenChange(false),
  );
  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      size="md"
      title={t('publishing.environments.editTitle', { name: environment.name })}
      dirty={form.formState.isDirty}
      pending={update.isPending}
      submitLabel={t('common.saveChanges')}
      pendingLabel={t('common.saving')}
      onSubmit={(event) => void onSubmit(event)}
    >
      {conflicted ? (
        <Alert variant="warning" role="status">
          <RefreshCw aria-hidden="true" />
          <AlertDescription>{t('publishing.conflictReloaded')}</AlertDescription>
        </Alert>
      ) : null}
      <Form control={form.control} stored={environment} />
      <FormError error={error} />
    </FormSheet>
  );
};
