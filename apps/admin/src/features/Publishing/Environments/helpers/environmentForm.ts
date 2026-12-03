import type { CreateEnvironmentInput, Environment, UpdateEnvironmentInput } from '@shapio/client';
import { z } from 'zod';
import { SITE_KEY_PATTERN } from '@/features/Network/constants';
import { requiredText } from '@/helpers/validation';

export type EnvironmentFormMode = 'create' | 'edit';

const isHttpUrl = (value: string) => z.url({ protocol: /^https?$/ }).safeParse(value).success;

/**
 * Name, the upstream's URL and workspace key, and its read token (required when creating; on edit an empty
 * token keeps the stored one). Plain `http:` is only for a local upstream, so it needs private network
 * addresses allowed; the server checks the address itself.
 */
export const environmentSchema = (mode: EnvironmentFormMode) =>
  z
    .object({
      name: requiredText().max(100, 'validation.tooLong'),
      url: requiredText().max(2048, 'validation.tooLong').refine(isHttpUrl, 'validation.url'),
      upstreamSiteKey: z.string().trim().regex(SITE_KEY_PATTERN, 'validation.siteKey'),
      secrets: z.object({ token: z.string().max(4096, 'validation.tooLong') }),
      allowPrivateNetwork: z.boolean(),
      enabled: z.boolean(),
    })
    .superRefine((values, context) => {
      if (mode === 'create' && values.secrets.token.trim() === '') {
        context.addIssue({ code: 'custom', path: ['secrets', 'token'], message: 'validation.required' });
      }
      if (values.url.trim().startsWith('http:') && !values.allowPrivateNetwork) {
        context.addIssue({ code: 'custom', path: ['url'], message: 'validation.environmentHttp' });
      }
    });

export type EnvironmentFormValues = z.infer<ReturnType<typeof environmentSchema>>;

export const EMPTY_ENVIRONMENT: EnvironmentFormValues = {
  name: '',
  url: '',
  upstreamSiteKey: '',
  secrets: { token: '' },
  allowPrivateNetwork: false,
  enabled: true,
};

/** A saved environment as form values; the token is write-only and never prefilled. */
export const toEnvironmentValues = (environment: Environment): EnvironmentFormValues => ({
  name: environment.name,
  url: environment.url,
  upstreamSiteKey: environment.upstreamSiteKey,
  secrets: { token: '' },
  allowPrivateNetwork: environment.allowPrivateNetwork,
  enabled: environment.enabled,
});

const sentValues = (values: EnvironmentFormValues) => ({
  name: values.name.trim(),
  url: values.url.trim(),
  upstreamSiteKey: values.upstreamSiteKey.trim(),
  allowPrivateNetwork: values.allowPrivateNetwork,
  enabled: values.enabled,
});

export const toCreateEnvironmentInput = (values: EnvironmentFormValues): CreateEnvironmentInput => ({
  ...sentValues(values),
  token: values.secrets.token.trim(),
});

/**
 * The PATCH: only the fields that changed and the version the edit started from; the token only when a new
 * one was typed (left empty, the stored token stays).
 */
export const toUpdateEnvironmentInput = (
  values: EnvironmentFormValues,
  initial: EnvironmentFormValues,
  expectedVersion: number,
): UpdateEnvironmentInput => {
  const next = sentValues(values);
  const before = sentValues(initial);
  const changed = Object.fromEntries(
    Object.entries(next).filter(([key, value]) => value !== before[key as keyof typeof before]),
  ) as Partial<typeof next>;
  const token = values.secrets.token.trim();
  return { ...changed, ...(token ? { token } : {}), expectedVersion };
};
