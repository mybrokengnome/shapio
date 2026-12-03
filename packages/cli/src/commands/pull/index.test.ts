import type { PromotionDryRun, PromotionPlanDefinition, PromotionPlanEntry } from '@shapio/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliIo } from '../../types.js';
import { environmentsCommand } from '../environments/index.js';
import { incomingCommand } from '../incoming/index.js';
import { pullCommand } from './index.js';

const SET_ID = '11111111-1111-4111-8111-111111111111';
const ENTRY_ID = '22222222-2222-4222-8222-222222222222';
const ARRIVED_ID = '33333333-3333-4333-8333-333333333333';
const HASH = `sha256:${'a'.repeat(64)}`;
const PIN = `pin:${'a'.repeat(64)}`;
const TOKEN = 'upstream-secret-token-value';

const ENVIRONMENT = {
  id: 'env-1',
  name: 'Staging',
  position: 0,
  url: 'https://staging.test',
  upstreamSiteKey: 'main',
  hasSecret: true,
  secretEnvRef: null,
  secretUnreadable: false,
  allowPrivateNetwork: false,
  enabled: true,
  createdBy: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  version: 1,
};

const entry = (overrides: Partial<PromotionPlanEntry> = {}): PromotionPlanEntry => ({
  entryId: ENTRY_ID,
  upstreamEntryId: ENTRY_ID,
  modelId: 'm1',
  modelApiKey: 'page',
  title: 'Home',
  locale: 'en',
  upstreamLocale: 'en',
  action: 'publish',
  status: 'updated',
  reason: null,
  detail: null,
  targetPin: `pin:${'0'.repeat(64)}`,
  overwrite: false,
  draftKept: false,
  fields: [],
  ...overrides,
});

const DEFINITION_ID = '44444444-4444-4444-8444-444444444444';
const DEFINITION_PIN = `pin:${'c'.repeat(64)}`;

const definition = (overrides: Partial<PromotionPlanDefinition> = {}): PromotionPlanDefinition => ({
  id: DEFINITION_ID,
  kind: 'collection',
  scope: 'site',
  apiKey: 'page',
  action: 'conflict',
  reason: 'definitionDiffers',
  baseVersion: 2,
  breaking: false,
  destructive: false,
  changes: [],
  olderClientsEffects: [],
  issues: [],
  before: { apiKey: 'page', label: 'Page', fields: [{ id: 'f1', apiKey: 'title', required: false }] },
  after: {
    apiKey: 'page',
    label: 'Pages',
    fields: [
      { id: 'f1', apiKey: 'title', required: true },
      { id: 'f2', apiKey: 'summary' },
    ],
  },
  dependency: true,
  targetPin: DEFINITION_PIN,
  overwrite: false,
  ...overrides,
});

const planWith = (
  entries: PromotionPlanEntry[],
  definitions: PromotionPlanDefinition[] = [],
): PromotionDryRun => {
  const conflicts =
    entries.filter((item) => item.status === 'conflict' && !item.overwrite).length +
    definitions.filter((item) => item.action === 'conflict' && !item.overwrite).length;
  return {
    upstream: {
      url: ENVIRONMENT.url,
      siteKey: 'main',
      shapioVersion: '0.10.0',
      schemaVersion: 's:4',
      changeSet: {
        id: SET_ID,
        title: 'Spring launch',
        description: '',
        shippedSeq: 7,
        shippedAt: '2026-12-01T00:00:00.000Z',
        promotedFrom: null,
      },
    },
    bundleDigest: HASH,
    definitions,
    entries,
    media: { files: [], folders: 0, conflicts: [] },
    permissions: { refused: [] },
    acknowledgements: { breaking: false, destructive: false },
    olderClients: { versions: [], truncated: false },
    target: { schemaVersion: 3, snapshot: 2, openSetsTouchingSameDefinitions: [] },
    conflicts,
    ok: conflicts === 0,
    alreadyPulled: null,
  };
};

const CONFLICT = entry({
  status: 'conflict',
  reason: 'changedOnTarget',
  targetPin: PIN,
  fields: [
    {
      fieldId: 'f1',
      apiKey: 'title',
      label: 'Title',
      type: 'string',
      before: 'Here',
      after: 'Upstream',
      summary: { before: 'Here', after: 'Upstream' },
    },
    {
      fieldId: 'f2',
      apiKey: 'body',
      label: 'Body',
      type: 'richtext',
      before: { format: 'shapio-richtext', version: 1, doc: { type: 'doc' } },
      after: { format: 'shapio-richtext', version: 1, doc: { type: 'doc' } },
      summary: { before: 'Old words', after: 'New words' },
    },
  ],
});

type Sent = { method: string; path: string; body: unknown };

/** A fake instance: answers by "METHOD path" (query string included) and records what was sent. */
const fakeInstance = (routes: Record<string, (body: unknown) => [number, unknown]>) => {
  const sent: Sent[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const method = init.method ?? 'GET';
      const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      const path = `${url.pathname}${url.search}`;
      sent.push({ method, path, body });
      const route = routes[`${method} ${path}`];
      const [status, answer] = route ? route(body) : [404, { error: { code: 'NOT_FOUND', message: path } }];
      return new Response(status === 204 ? null : JSON.stringify(answer), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  return sent;
};

const captureIo = (env: Record<string, string> = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    env: { SHAPIO_URL: 'http://cms.test', SHAPIO_TOKEN: 'admin-token', ...env },
  };
  return { io, out: () => out.join(''), err: () => err.join('') };
};

const LIST = { 'GET /api/admin/environments': () => [200, [ENVIRONMENT]] as [number, unknown] };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('shapio pull', () => {
  it('prints a dry run with conflicts and exits 2 without pulling', async () => {
    const sent = fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': () => [200, planWith([CONFLICT])],
    });
    const { io, out } = captureIo();
    expect(await pullCommand.run(['staging', SET_ID, '--dry-run'], io)).toBe(2);
    expect(out()).toContain(
      `conflict  publish page "Home" ${ENTRY_ID}/en: the published content here is not what the upstream had before this set`,
    );
    expect(out()).toContain('title: "Here" -> "Upstream"');
    // A rich text field shows the server's summary, not its stored JSON.
    expect(out()).toContain('body: "Old words" -> "New words"');
    expect(out()).toContain(`--overwrite <entry ID>/<locale>`);
    expect(out()).toContain(`  ${ENTRY_ID}/en`);
    expect(sent.some((request) => request.path === '/api/admin/promotions')).toBe(false);
  });

  it('refuses to pull while conflicts remain', async () => {
    const sent = fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': () => [200, planWith([CONFLICT])],
    });
    const { io, err } = captureIo();
    expect(await pullCommand.run(['Staging', SET_ID], io)).toBe(2);
    expect(err()).toContain('Nothing was pulled.');
    expect(sent.map((request) => request.path)).not.toContain('/api/admin/promotions');
  });

  it('overwrites with the plan hash, follows the pull, and ships the arrived set', async () => {
    let polls = 0;
    const sent = fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': (body) => {
        const chosen = (body as { overwrite?: unknown[] }).overwrite;
        return [200, planWith([chosen ? { ...CONFLICT, overwrite: true } : CONFLICT])];
      },
      'POST /api/admin/promotions': () => [202, { id: 'p1', status: 'queued', changeSetId: null }],
      'GET /api/admin/promotions/p1': () => {
        polls += 1;
        return [
          200,
          polls < 2
            ? { id: 'p1', status: 'creating' }
            : { id: 'p1', status: 'done', changeSetId: ARRIVED_ID },
        ];
      },
      [`GET /api/admin/change-sets/${ARRIVED_ID}`]: () => [
        200,
        { id: ARRIVED_ID, status: 'open', version: 4 },
      ],
      [`POST /api/admin/change-sets/${ARRIVED_ID}/ship`]: () => [
        200,
        { id: ARRIVED_ID, status: 'shipped', shippedSnapshot: 9 },
      ],
    });
    const { io, out } = captureIo();
    expect(await pullCommand.run(['staging', SET_ID, '--overwrite', ENTRY_ID, '--ship'], io)).toBe(0);
    const overwrite = [{ entryId: ENTRY_ID, locale: 'en', targetPin: PIN }];
    expect(
      sent.filter((request) => request.path.endsWith('/dry-run')).map((request) => request.body),
    ).toEqual([{ changeSetId: SET_ID }, { changeSetId: SET_ID, overwrite }]);
    expect(sent.find((request) => request.path === '/api/admin/promotions')?.body).toEqual({
      environmentId: 'env-1',
      changeSetId: SET_ID,
      overwrite,
    });
    expect(sent.find((request) => request.path.endsWith('/ship'))?.body).toEqual({ expectedVersion: 4 });
    expect(out()).toContain(`Arrived as open change set ${ARRIVED_ID}.`);
    expect(out()).toContain('Shipped as snapshot 9.');
  });

  it('exits 2 when a set here already holds the upstream set, and 2 when the pull is refused', async () => {
    fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': () => [200, planWith([entry()])],
      'POST /api/admin/promotions': () => [
        409,
        {
          error: { code: 'PROMOTION_ALREADY_PULLED', message: 'Already here', details: { changeSetId: 'x' } },
        },
      ],
    });
    const already = captureIo();
    expect(await pullCommand.run(['staging', SET_ID], already.io)).toBe(2);
    expect(already.err()).toContain('Already pulled as change set x');

    fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': () => [200, planWith([entry()])],
      'POST /api/admin/promotions': () => [
        202,
        {
          id: 'p2',
          status: 'refused',
          // A pull keeps a summary of its plan: IDs and statuses, no reasons, titles, or content.
          plan: {
            bundleDigest: HASH,
            ok: false,
            conflicts: 1,
            definitions: [],
            entries: [
              {
                entryId: ENTRY_ID,
                modelId: 'm1',
                locale: 'en',
                action: 'publish',
                status: 'conflict',
              },
            ],
            restrictedEntries: 2,
            media: { files: 0, folders: 0, conflicts: [] },
            permissions: { refused: [] },
          },
          error: { code: 'PROMOTION_REFUSED', message: 'Conflicts' },
        },
      ],
    });
    const refused = captureIo();
    expect(await pullCommand.run(['staging', SET_ID], refused.io)).toBe(2);
    expect(refused.err()).toContain('The pull was refused: Conflicts');
    expect(refused.err()).toContain(`entry ${ENTRY_ID} (en): conflict`);
    expect(refused.err()).toContain('2 entries not shown: you cannot read every field of these types here');
  });

  it('says when a set here already holds the upstream set, and pulls nothing', async () => {
    const sent = fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': () => [
        200,
        // The server sends an empty plan when the set is already here.
        { ...planWith([]), alreadyPulled: { changeSetId: ARRIVED_ID, status: 'shipped' } },
      ],
    });
    const dry = captureIo();
    expect(await pullCommand.run(['staging', SET_ID, '--dry-run'], dry.io)).toBe(2);
    expect(dry.out()).toContain(`Already pulled (change set ${ARRIVED_ID}, status shipped)`);
    expect(dry.out()).not.toContain('No conflicts');
    const pull = captureIo();
    expect(await pullCommand.run(['staging', SET_ID], pull.io)).toBe(2);
    expect(sent.map((request) => request.path)).not.toContain('/api/admin/promotions');
  });

  it('counts restricted entries, explains stale choices and deleted entries, and exits 0 on nothing to change', async () => {
    const restricted = entry({ status: 'restricted', targetPin: null, title: null });
    const stale = entry({
      entryId: '44444444-4444-4444-8444-444444444444',
      upstreamEntryId: '44444444-4444-4444-8444-444444444444',
      status: 'conflict',
      reason: 'staleOverwrite',
    });
    const deleted = entry({
      entryId: '55555555-5555-4555-8555-555555555555',
      upstreamEntryId: '55555555-5555-4555-8555-555555555555',
      status: 'conflict',
      reason: 'deletedOnTarget',
    });
    fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': () => [
        200,
        planWith([restricted, restricted, stale, deleted]),
      ],
    });
    const dry = captureIo();
    expect(await pullCommand.run(['staging', SET_ID, '--dry-run'], dry.io)).toBe(2);
    expect(dry.out()).toContain('2 entries not shown: you cannot read every field of these types here');
    expect(dry.out()).toContain('run the dry run again');
    expect(dry.out()).toContain(
      'duplicate the entry on the upstream and pull a change set that publishes the copy',
    );
    expect(dry.out()).not.toContain(`${ENTRY_ID}/en`);

    fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': () => [200, planWith([entry()])],
      'POST /api/admin/promotions': () => [
        202,
        { id: 'p3', status: 'done', changeSetId: null, nothingToChange: true },
      ],
    });
    const nothing = captureIo();
    expect(await pullCommand.run(['staging', SET_ID], nothing.io)).toBe(0);
    expect(nothing.out()).toContain('Nothing to change here');
  });

  it('reports the upstream rate limit at once, with the wait', async () => {
    let dryRuns = 0;
    fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': () => {
        dryRuns += 1;
        return [
          429,
          {
            error: {
              code: 'PROMOTION_UPSTREAM_BUSY',
              message: 'The upstream is rate limiting this instance; try again in 30 seconds',
              details: { status: 429, retryAfter: 30 },
            },
          },
        ];
      },
    });
    const { io, err } = captureIo();
    expect(await pullCommand.run(['staging', SET_ID], io)).toBe(1);
    expect(err()).toContain('the upstream is rate limiting; try again in 30 seconds');
    expect(dryRuns).toBe(1);
  });

  it('reports a busy dry run at once, with the wait', async () => {
    let dryRuns = 0;
    fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': () => {
        dryRuns += 1;
        return [
          429,
          {
            error: {
              code: 'PROMOTION_DRY_RUN_BUSY',
              message: 'Too many dry runs are in progress on this server; try again in 5 seconds',
              details: { retryAfter: 5 },
            },
          },
        ];
      },
    });
    const { io, err } = captureIo();
    expect(await pullCommand.run(['staging', SET_ID, '--dry-run'], io)).toBe(1);
    expect(err()).toContain('another dry run is in progress; try again in 5 seconds');
    expect(dryRuns).toBe(1);
  });

  it('lists the entries a ship found changed here since the pull', async () => {
    fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': () => [200, planWith([entry()])],
      'POST /api/admin/promotions': () => [202, { id: 'p4', status: 'done', changeSetId: ARRIVED_ID }],
      [`GET /api/admin/change-sets/${ARRIVED_ID}`]: () => [
        200,
        { id: ARRIVED_ID, status: 'open', version: 1 },
      ],
      [`POST /api/admin/change-sets/${ARRIVED_ID}/ship`]: () => [
        409,
        {
          error: {
            code: 'PROMOTION_TARGET_MOVED',
            message: '2 entries changed on this workspace since the change set was pulled',
            details: {
              items: [{ itemId: 'i1', entryId: ENTRY_ID, locale: 'en' }, { locale: 'de' }],
              hidden: 1,
            },
          },
        },
      ],
    });
    const { io, err } = captureIo();
    expect(await pullCommand.run(['staging', SET_ID, '--ship'], io)).toBe(2);
    expect(err()).toContain(`entry ${ENTRY_ID} (en)`);
    expect(err()).toContain('1 more entry: you cannot read every field of these types here');
    expect(err()).toContain('entry ? (de)');
  });

  it('names a set by its exact title and refuses an overwrite of an entry the set does not hold', async () => {
    fakeInstance({
      ...LIST,
      'GET /api/admin/environments/env-1/incoming': () => [
        200,
        { items: [{ id: SET_ID, title: 'Spring launch' }], nextCursor: null },
      ],
      'POST /api/admin/environments/env-1/dry-run': () => [200, planWith([CONFLICT])],
    });
    const { io, err } = captureIo();
    expect(await pullCommand.run(['staging', 'Spring launch', '--overwrite', 'nope/en'], io)).toBe(1);
    expect(err()).toContain('--overwrite nope/en: the change set holds no such entry locale');
    expect(await pullCommand.run(['staging', 'Autumn'], io)).toBe(1);
    expect(err()).toContain('has no shipped change set titled "Autumn"');
  });
});

describe('shapio pull --use-upstream', () => {
  it("prints a differing content type the set's entries need, and pulls with the upstream's version chosen", async () => {
    let polls = 0;
    const sent = fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': (body) => {
        const chosen = (body as { overwrite?: unknown[] }).overwrite;
        const page = chosen ? definition({ action: 'update', reason: null, overwrite: true }) : definition();
        return [200, planWith([entry()], [page])];
      },
      'POST /api/admin/promotions': () => [202, { id: 'p1', status: 'queued' }],
      'GET /api/admin/promotions/p1': () => {
        polls += 1;
        return [200, { id: 'p1', status: 'done', changeSetId: ARRIVED_ID }];
      },
    });
    const dry = captureIo();
    expect(await pullCommand.run(['staging', SET_ID, '--dry-run'], dry.io)).toBe(2);
    expect(dry.out()).toContain("conflict  collection page, needed by this set's entries: it differs here");
    expect(dry.out()).toContain('      title: different here');
    expect(dry.out()).toContain('      summary: only upstream');
    expect(dry.out()).toContain('      label: "Page" here, "Pages" upstream');
    expect(dry.out()).toContain('--use-upstream <API ID> for each of:\n  page');

    const { io, out } = captureIo();
    expect(await pullCommand.run(['staging', SET_ID, '--use-upstream', 'page'], io)).toBe(0);
    const overwrite = [{ definitionId: DEFINITION_ID, targetPin: DEFINITION_PIN }];
    expect(sent.find((request) => request.path === '/api/admin/promotions')?.body).toEqual({
      environmentId: 'env-1',
      changeSetId: SET_ID,
      overwrite,
    });
    expect(out()).toContain("overwrite collection page, needed by this set's entries");
    expect(polls).toBe(1);
  });

  it('refuses --use-upstream for a content type that does not differ here', async () => {
    fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/dry-run': () => [
        200,
        planWith([entry()], [definition({ action: 'create', reason: null, dependency: false })]),
      ],
    });
    const { io, err } = captureIo();
    expect(await pullCommand.run(['staging', SET_ID, '--use-upstream', DEFINITION_ID], io)).toBe(1);
    expect(err()).toContain(`--use-upstream ${DEFINITION_ID}: nothing to choose`);
    expect(await pullCommand.run(['staging', SET_ID, '--use-upstream', 'post'], io)).toBe(1);
    expect(err()).toContain('--use-upstream post: the change set holds no such content type');
  });
});

describe('shapio environments', () => {
  it('adds an environment with the token from a variable and never prints it', async () => {
    const sent = fakeInstance({
      'POST /api/admin/environments': () => [201, ENVIRONMENT],
    });
    const { io, out, err } = captureIo({ STAGING_READ: TOKEN });
    const code = await environmentsCommand.run(
      [
        'add',
        '--name',
        'Staging',
        '--upstream-url',
        'https://staging.test',
        '--upstream-workspace',
        'main',
        '--upstream-token-env',
        'STAGING_READ',
      ],
      io,
    );
    expect(code).toBe(0);
    expect(sent[0]?.body).toEqual({
      name: 'Staging',
      url: 'https://staging.test',
      upstreamSiteKey: 'main',
      token: TOKEN,
    });
    expect(out() + err()).not.toContain(TOKEN);
  });

  it('refuses to add without a token and sends a server variable reference when asked', async () => {
    const sent = fakeInstance({ 'POST /api/admin/environments': () => [201, ENVIRONMENT] });
    const base = ['add', '--name', 'S', '--upstream-url', 'https://s.test', '--upstream-workspace', 'main'];
    const missing = captureIo();
    expect(await environmentsCommand.run(base, missing.io)).toBe(1);
    expect(missing.err()).toContain('Set SHAPIO_UPSTREAM_TOKEN');
    const wrong = captureIo();
    expect(await environmentsCommand.run([...base, '--upstream-token-ref', 'STAGING_TOKEN'], wrong.io)).toBe(
      1,
    );
    expect(wrong.err()).toContain('SHAPIO_UPSTREAM_URL_<NAME>');
    expect(sent).toHaveLength(0);
    const ref = captureIo();
    expect(
      await environmentsCommand.run(
        [...base, '--upstream-token-ref', 'SHAPIO_UPSTREAM_TOKEN_STAGING'],
        ref.io,
      ),
    ).toBe(0);
    expect((sent[0]?.body as { token: string }).token).toBe('${ENV:SHAPIO_UPSTREAM_TOKEN_STAGING}');
  });

  it('lists environments and exits 1 when a test finds an error', async () => {
    fakeInstance({
      ...LIST,
      'POST /api/admin/environments/env-1/test': () => [
        200,
        {
          ok: false,
          upstream: null,
          checks: [{ name: 'reach', ok: false, level: 'error', code: null, message: 'Connection refused' }],
        },
      ],
    });
    const list = captureIo();
    expect(await environmentsCommand.run(['list'], list.io)).toBe(0);
    expect(list.out()).toBe('Staging\thttps://staging.test\tworkspace main\ttoken stored\n');
    const test = captureIo();
    expect(await environmentsCommand.run(['test', 'staging'], test.io)).toBe(1);
    expect(test.err()).toContain('error   reach: Connection refused');
  });
});

describe('shapio incoming', () => {
  it('lists the first page and says when more exist', async () => {
    fakeInstance({
      ...LIST,
      'GET /api/admin/environments/env-1/incoming': () => [
        200,
        {
          items: [
            {
              id: SET_ID,
              title: 'Spring launch',
              shippedAt: '2026-12-01T00:00:00.000Z',
              shippedSeq: 7,
              counts: { entries: 2, schema: 1 },
              promotedFrom: null,
              pulled: { changeSetId: ARRIVED_ID, status: 'open' },
            },
          ],
          nextCursor: 'c2',
        },
      ],
    });
    const { io, out } = captureIo();
    expect(await incomingCommand.run(['staging'], io)).toBe(0);
    expect(out()).toContain(
      `${SET_ID}\tsnapshot 7\t2026-12-01T00:00:00.000Z\t1 schema change, 2 entries\tSpring launch\tpulled as ${ARRIVED_ID} (open)`,
    );
    expect(out()).toContain('pass --all');
  });
});
