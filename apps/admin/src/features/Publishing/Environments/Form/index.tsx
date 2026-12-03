import { UPSTREAM_TOKEN_ENV_PREFIX, type Environment } from '@shapio/client';
import type { Control } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { FormSwitchField } from '@/components/FormSwitchField';
import { FormTextField } from '@/components/FormTextField';
import { SecretField } from '../../Deployments/SecretField';
import type { EnvironmentFormValues } from '../helpers/environmentForm';

type FormProps = {
  control: Control<EnvironmentFormValues>;
  /** The saved environment when editing: its token shows as stored, never its value. */
  stored?: Pick<Environment, 'hasSecret' | 'secretEnvRef'> | undefined;
};

/** An environment's fields: name, the upstream's address and workspace, its read token, and switches. */
export const Form = ({ control, stored }: FormProps) => {
  const { t } = useTranslation();
  return (
    <>
      <FormTextField
        control={control}
        name="name"
        label={t('publishing.environments.name')}
        placeholder={t('publishing.environments.namePlaceholder')}
        autoComplete="off"
      />
      <FormTextField
        control={control}
        name="url"
        type="url"
        label={t('publishing.environments.url')}
        hint={t('publishing.environments.urlHint')}
        placeholder={t('publishing.environments.urlPlaceholder')}
        autoComplete="off"
        spellCheck={false}
      />
      <FormTextField
        control={control}
        name="upstreamSiteKey"
        label={t('publishing.environments.upstreamWorkspace')}
        hint={t('publishing.environments.upstreamWorkspaceHint')}
        autoComplete="off"
        spellCheck={false}
        className="font-mono"
      />
      <SecretField
        control={control}
        name="token"
        label={t('publishing.environments.token')}
        hint={t('publishing.environments.tokenHint')}
        envHint={t('publishing.environments.tokenEnvHint', { prefix: UPSTREAM_TOKEN_ENV_PREFIX })}
        stored={stored?.hasSecret ?? false}
        envVar={stored?.secretEnvRef ?? null}
      />
      <FormSwitchField control={control} name="enabled" label={t('publishing.enabled')} />
      <FormSwitchField
        control={control}
        name="allowPrivateNetwork"
        label={t('publishing.fields.allowPrivateNetwork')}
        hint={t('publishing.fields.allowPrivateNetworkHint')}
      />
    </>
  );
};
