import { BlockList } from 'node:net';
import { describe, expect, it } from 'vitest';
import { PROMOTION_ERRORS } from '../constants/promotion.js';
import type { PublishingRuntime } from '../publishing/runtime.js';
import { checkEnvironmentUrl } from './environments.js';

const runtime = (allowPrivate = true) => {
  const allowlist = new BlockList();
  if (allowPrivate) {
    allowlist.addSubnet('10.0.0.0', 8, 'ipv4');
  }
  return {
    urls: { publicUrl: 'https://cms.example.com/base' },
    allowlist,
    resolve: async (host: string) => [
      { address: host.endsWith('.internal') ? '10.1.2.3' : '93.184.216.34', family: 4 },
    ],
  } as unknown as PublishingRuntime;
};
const site = { id: '00000000-0000-4000-8000-000000000001', key: 'main' };

describe('checkEnvironmentUrl', () => {
  it('refuses this workspace itself, whatever the URL spelling', async () => {
    await expect(
      checkEnvironmentUrl(runtime(), site, {
        url: 'HTTPS://CMS.example.com:443/base/',
        upstreamSiteKey: 'main',
        allowPrivateNetwork: false,
      }),
    ).rejects.toMatchObject({ code: PROMOTION_ERRORS.environmentIsSelf });
  });

  it('refuses another workspace of this instance', async () => {
    await expect(
      checkEnvironmentUrl(runtime(), site, {
        url: 'https://cms.example.com/base',
        upstreamSiteKey: 'blog',
        allowPrivateNetwork: false,
      }),
    ).rejects.toMatchObject({ code: PROMOTION_ERRORS.sameInstance });
  });

  it('accepts https to another instance and stores the normalized URL', async () => {
    await expect(
      checkEnvironmentUrl(runtime(), site, {
        url: 'https://Dev.example.com/',
        upstreamSiteKey: 'main',
        allowPrivateNetwork: false,
      }),
    ).resolves.toBe('https://dev.example.com');
  });

  it('refuses plain http to a public host', async () => {
    await expect(
      checkEnvironmentUrl(runtime(), site, {
        url: 'http://dev.example.com',
        upstreamSiteKey: 'main',
        allowPrivateNetwork: true,
      }),
    ).rejects.toMatchObject({ code: PROMOTION_ERRORS.insecureUrl });
  });

  it('allows plain http only to an allowlisted private address with the opt-in', async () => {
    const input = { url: 'http://dev.internal:4000', upstreamSiteKey: 'main' };
    await expect(checkEnvironmentUrl(runtime(), site, { ...input, allowPrivateNetwork: true })).resolves.toBe(
      'http://dev.internal:4000',
    );
    await expect(
      checkEnvironmentUrl(runtime(), site, { ...input, allowPrivateNetwork: false }),
    ).rejects.toMatchObject({
      code: PROMOTION_ERRORS.insecureUrl,
    });
    await expect(
      checkEnvironmentUrl(runtime(false), site, { ...input, allowPrivateNetwork: true }),
    ).rejects.toMatchObject({
      code: PROMOTION_ERRORS.insecureUrl,
    });
  });
});
