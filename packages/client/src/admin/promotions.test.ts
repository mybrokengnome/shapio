import { describe, expect, it, vi } from 'vitest';
import { createClient } from '../client.js';
import { selectOverwrites } from './promotionPlan.js';
import type { PromotionPlan } from './promotionTypes.js';

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const setup = (body: unknown = {}) => {
  const fetch = vi.fn(async () => jsonResponse(200, body));
  const client = createClient({ baseUrl: 'https://cms.test/cms', token: 't', site: 'docs', fetch });
  const call = (index = 0) => {
    const [url, init] = fetch.mock.calls[index] as unknown as [string, RequestInit];
    const sent: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    return { url, method: init.method ?? 'GET', body: sent };
  };
  return { client, call };
};

const BASE = 'https://cms.test/cms/api/admin';

describe('environments api', () => {
  it('lists, creates, updates, tests, and removes environments', async () => {
    const { client, call } = setup();
    await client.admin.environments.list();
    await client.admin.environments.create({
      name: 'Staging',
      url: 'https://staging.test',
      upstreamSiteKey: 'main',
      token: '${ENV:STAGING_TOKEN}',
    });
    await client.admin.environments.update('e/1', { name: 'Stage', expectedVersion: 2 });
    await client.admin.environments.test('e/1');
    await client.admin.environments.remove('e/1');
    expect(call(0)).toEqual({ url: `${BASE}/environments`, method: 'GET', body: undefined });
    expect(call(1)).toMatchObject({ url: `${BASE}/environments`, method: 'POST' });
    expect(call(2)).toEqual({
      url: `${BASE}/environments/e%2F1`,
      method: 'PATCH',
      body: { name: 'Stage', expectedVersion: 2 },
    });
    expect(call(3)).toMatchObject({ url: `${BASE}/environments/e%2F1/test`, method: 'POST' });
    expect(call(4)).toMatchObject({ url: `${BASE}/environments/e%2F1`, method: 'DELETE' });
  });

  it('pages incoming sets and sends a dry run with overwrites', async () => {
    const { client, call } = setup();
    await client.admin.environments.incoming('e1');
    await client.admin.environments.incoming('e1', { cursor: 'next page' });
    const overwrite = [{ entryId: 'x', locale: 'en', targetPin: 'p0' }];
    await client.admin.environments.dryRun('e1', { changeSetId: 'c1', overwrite });
    expect(call(0).url).toBe(`${BASE}/environments/e1/incoming`);
    expect(call(1).url).toBe(`${BASE}/environments/e1/incoming?cursor=next+page`);
    expect(call(2)).toEqual({
      url: `${BASE}/environments/e1/dry-run`,
      method: 'POST',
      body: { changeSetId: 'c1', overwrite },
    });
  });
});

describe('promotions api', () => {
  it('pulls, lists, reads, and cancels pulls', async () => {
    const { client, call } = setup({ items: [{ id: 'p1' }] });
    await client.admin.promotions.pull({ environmentId: 'e1', changeSetId: 'c1' });
    await expect(client.admin.promotions.list({ environmentId: 'e1' })).resolves.toEqual([{ id: 'p1' }]);
    await client.admin.promotions.get('p1');
    await client.admin.promotions.cancel('p1');
    expect(call(0)).toEqual({
      url: `${BASE}/promotions`,
      method: 'POST',
      body: { environmentId: 'e1', changeSetId: 'c1' },
    });
    expect(call(1).url).toBe(`${BASE}/promotions?environmentId=e1`);
    expect(call(2).url).toBe(`${BASE}/promotions/p1`);
    expect(call(3)).toMatchObject({ url: `${BASE}/promotions/p1/cancel`, method: 'POST' });
  });
});

describe('models.setHome', () => {
  it('puts the home workspace (or null) with the version', async () => {
    const { client, call } = setup();
    await client.admin.models.setHome('m1', { siteId: 's1', version: 3 });
    await client.admin.models.setHome('m1', { siteId: null, version: 4 });
    expect(call(0)).toEqual({
      url: `${BASE}/models/m1/home`,
      method: 'PUT',
      body: { siteId: 's1', version: 3 },
    });
    expect(call(1).body).toEqual({ siteId: null, version: 4 });
  });
});

describe('content.referrers', () => {
  it('reads who links to an entry', async () => {
    const { client, call } = setup({ referrers: [], otherWorkspaces: { entries: 2 } });
    await expect(client.admin.content.referrers('author', 'a/1')).resolves.toEqual({
      referrers: [],
      otherWorkspaces: { entries: 2 },
    });
    expect(call(0).url).toBe(`${BASE}/content/author/a%2F1/referrers`);
  });
});

describe('selectOverwrites', () => {
  const plan = {
    entries: [
      {
        entryId: 'e1',
        upstreamEntryId: 'u1',
        locale: 'en',
        reason: 'changedOnTarget',
        overwrite: false,
        targetPin: 'h1',
      },
      {
        entryId: 'e1',
        upstreamEntryId: 'u1',
        locale: 'de',
        reason: null,
        overwrite: false,
        targetPin: 'p0',
      },
      {
        entryId: 'e2',
        upstreamEntryId: 'e2',
        locale: 'en',
        reason: 'missingOnTarget',
        overwrite: false,
        targetPin: 'h3',
      },
      {
        entryId: 'e3',
        upstreamEntryId: 'e3',
        locale: 'en',
        reason: 'homeElsewhere',
        overwrite: false,
        targetPin: 'h4',
      },
    ],
    definitions: [
      { id: 'd1', apiKey: 'page', reason: 'definitionDiffers', overwrite: false, targetPin: 'h2' },
      { id: 'd2', apiKey: 'post', reason: null, overwrite: false, targetPin: 'p0' },
    ],
  } as unknown as PromotionPlan;

  it('takes changed entry locales and differing content types, with the pins the plan saw', () => {
    expect(selectOverwrites(plan, [{ entryId: 'u1' }, { definition: 'page' }])).toEqual({
      overwrite: [
        { entryId: 'e1', locale: 'en', targetPin: 'h1' },
        { definitionId: 'd1', targetPin: 'h2' },
      ],
      missing: [],
      unchanged: [],
    });
  });

  it('takes an entry missing here (the overwrite creates it) but never a shared entry homed elsewhere', () => {
    expect(selectOverwrites(plan, [{ entryId: 'e2' }, { entryId: 'e3' }])).toEqual({
      overwrite: [{ entryId: 'e2', locale: 'en', targetPin: 'h3' }],
      missing: [],
      unchanged: [{ entryId: 'e3' }],
    });
  });

  it('reports picks the plan does not hold or that do not differ here', () => {
    const picks = [{ entryId: 'e1', locale: 'de' }, { definition: 'post' }, { definition: 'nope' }];
    expect(selectOverwrites(plan, picks)).toEqual({
      overwrite: [],
      missing: [{ definition: 'nope' }],
      unchanged: [{ entryId: 'e1', locale: 'de' }, { definition: 'post' }],
    });
  });
});
