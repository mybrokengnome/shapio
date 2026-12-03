import type { Environment } from '@shapio/client';
import { useTranslation } from 'react-i18next';
import { FormError } from '@/components/FormError';
import { FormSheet } from '@/components/FormSheet';
import { Form } from '../Form';
import { useCreateEnvironmentForm } from '../hooks/useCreateEnvironmentForm';

type CreateSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (environment: Environment) => void;
};

export const CreateSheet = ({ open, onOpenChange, onCreated }: CreateSheetProps) => {
  const { t } = useTranslation();
  const { form, onSubmit, createEnvironment } = useCreateEnvironmentForm(open, onCreated);
  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      size="md"
      title={t('publishing.environments.createTitle')}
      dirty={form.formState.isDirty}
      pending={createEnvironment.isPending}
      submitLabel={t('common.create')}
      pendingLabel={t('common.saving')}
      onSubmit={(event) => void onSubmit(event)}
    >
      <Form control={form.control} />
      <FormError error={createEnvironment.error} />
    </FormSheet>
  );
};
