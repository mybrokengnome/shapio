import { describe, expect, it } from 'vitest';
import type { PromotedFrom } from './format.js';
import type { ParsedBundle } from './parse.js';
import { provenanceOf } from './provenance.js';

const ID = '0f9a3c64-3b51-4a43-9d1f-6f5b8f2a9c10';
const OTHER = '6a1d2b3c-4d5e-4f60-8a71-92b3c4d5e6f7';
const PULL = '9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const HASH = `sha256:${'a'.repeat(64)}`;
const DIGEST = `sha256:${'b'.repeat(64)}`;
const environment = { name: 'Staging', url: 'https://staging.example.com', upstreamSiteKey: 'main' };

/** A bundle whose header claims to come from another instance and workspace than the environment's. */
const bundleOf = (promotedFrom: PromotedFrom | null) =>
  ({
    header: {
      upstream: { url: 'https://bank.example.com', siteKey: 'claimed' },
      changeSet: { id: OTHER, title: 'Launch', shippedSeq: 40, promotedFrom },
    },
    digest: DIGEST,
  }) as unknown as ParsedBundle;

const devHop = {
  environmentName: null,
  reportedByUpstream: true,
  url: 'https://dev.example.com',
  siteKey: 'main',
  changeSetId: ID,
  title: 'Launch',
  shippedSeq: 12,
};
const stagingHop = {
  environmentName: 'Staging',
  reportedByUpstream: false,
  url: 'https://staging.example.com',
  siteKey: 'main',
  changeSetId: OTHER,
  title: 'Launch',
  shippedSeq: 40,
};

describe('the provenance of a pulled set (plan promotion §7)', () => {
  it('builds the direct hop from the environment, not from the URL a hostile bundle header claims', () => {
    expect(provenanceOf(bundleOf(null), environment, PULL)).toEqual({
      origin: stagingHop,
      via: [],
      promotionId: PULL,
      bundleDigest: DIGEST,
    });
  });

  it('marks the hops an upstream reports as reported, and clears the environment names it sent', () => {
    const upstream: PromotedFrom = {
      // The upstream named its own environment on its hop and called it checked; neither holds here.
      origin: { ...devHop, environmentName: 'Dev', reportedByUpstream: false },
      via: [],
      promotionId: ID,
      bundleDigest: HASH,
    };
    const provenance = provenanceOf(bundleOf(upstream), environment, PULL);
    expect(provenance.origin).toEqual(devHop);
    expect(provenance.via).toEqual([stagingHop]);
    expect(provenance.via.at(-1)?.environmentName).toBe('Staging');
  });
});
