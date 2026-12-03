import { describe, expect, it } from 'vitest';
import { STAGING } from '@/test/promotionFixtures';
import {
  EMPTY_ENVIRONMENT,
  environmentSchema,
  toCreateEnvironmentInput,
  toEnvironmentValues,
  toUpdateEnvironmentInput,
} from './environmentForm';

const valid = {
  ...EMPTY_ENVIRONMENT,
  name: ' Staging ',
  url: 'https://staging.example.com ',
  upstreamSiteKey: 'main',
  secrets: { token: ' tok_123 ' },
};

const issuesOf = (mode: 'create' | 'edit', values: unknown) => {
  const result = environmentSchema(mode).safeParse(values);
  return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join('.')}:${issue.message}`);
};

describe('environment form', () => {
  it('needs a token to create, not to edit (an empty token keeps the stored one)', () => {
    const noToken = { ...valid, secrets: { token: '' } };
    expect(issuesOf('create', noToken)).toEqual(['secrets.token:validation.required']);
    expect(issuesOf('edit', noToken)).toEqual([]);
  });

  it('takes plain http only with private network addresses allowed', () => {
    const local = { ...valid, url: 'http://127.0.0.1:4500' };
    expect(issuesOf('create', local)).toEqual(['url:validation.environmentHttp']);
    expect(issuesOf('create', { ...local, allowPrivateNetwork: true })).toEqual([]);
  });

  it('checks the URL and the upstream workspace key', () => {
    expect(issuesOf('create', { ...valid, url: 'ftp://x', upstreamSiteKey: 'Main Site' })).toEqual([
      'url:validation.url',
      'upstreamSiteKey:validation.siteKey',
    ]);
  });

  it('sends trimmed values and the token on create', () => {
    expect(toCreateEnvironmentInput(valid)).toEqual({
      name: 'Staging',
      url: 'https://staging.example.com',
      upstreamSiteKey: 'main',
      token: 'tok_123',
      allowPrivateNetwork: false,
      enabled: true,
    });
  });

  it('never prefills the token, and an edit sends only what changed', () => {
    const initial = toEnvironmentValues(STAGING);
    expect(initial.secrets.token).toBe('');
    expect(toUpdateEnvironmentInput(initial, initial, STAGING.version)).toEqual({ expectedVersion: 1 });
    expect(
      toUpdateEnvironmentInput(
        { ...initial, name: 'Staging 2', secrets: { token: ' new ' } },
        initial,
        STAGING.version,
      ),
    ).toEqual({ name: 'Staging 2', token: 'new', expectedVersion: 1 });
  });
});
