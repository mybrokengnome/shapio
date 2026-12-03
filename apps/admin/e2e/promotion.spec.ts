import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { captureScreen } from './support/capture';
import { ADMIN_URL } from './support/constants';
import {
  dryRunBody,
  errorBody,
  fulfillJson,
  pinOf,
  planEntry,
  planSummary,
  promotionBody,
  routeIncoming,
  staleDefinition,
} from './support/promotionMocks';
import { ADMIN_API, adminRequest, signInAsOwner } from './support/session';
import { startUpstream, upstreamRequest, type Upstream } from './support/upstream';

/**
 * Pulling a change set from another instance (plan promotion §9, §11) against two real servers: this run's
 * server is the target, and a second one started here is the upstream. On the upstream a set adds a field and
 * publishes a new entry, and ships. Here: an environment is created with an export-only token and tested;
 * Changes links to Incoming; the dry run shows the field and the entry; the pull runs to its end; the
 * arrived set shows where it came from; and it ships. Then the definitions a set's entries need: a content
 * type created live on the upstream outside any set arrives with the set and is created here, and one that
 * differs here is replaced with the upstream's version once chosen in the dry run. Captured at 1440 and 390 in
 * light and dark with axe.
 */
test.describe.configure({ mode: 'serial' });

const UPSTREAM_OWNER = {
  name: 'Grace Hopper',
  email: 'grace@example.com',
  password: 'compiler-a0-1952-cobol',
};
const MODEL_KEY = 'promoArticle';
const SET_TITLE = 'Launch post';
const ENTRY_TITLE = 'We are launching';
const ENVIRONMENT = 'Staging';
const BOTH = { viewports: ['desktop', 'phone'] } as const;
/** The same stable IDs on both instances: the model is the same definition there and here. */
const MODEL = {
  id: '7a3c1e52-4b6d-4f80-9a1b-2c3d4e5f6a70',
  kind: 'collection',
  apiKey: MODEL_KEY,
  pluralApiKey: 'promoArticles',
  label: 'Promo article',
  fields: [{ id: '7a3c1e52-4b6d-4f80-9a1b-2c3d4e5f6a71', apiKey: 'title', label: 'Title', type: 'string' }],
};
const SUMMARY_FIELD = {
  id: '7a3c1e52-4b6d-4f80-9a1b-2c3d4e5f6a72',
  apiKey: 'summary',
  label: 'Summary',
  type: 'string',
};
/** Created live on the upstream outside any set: missing here until a set's entry brings it. */
const NOTE_MODEL = {
  id: '7a3c1e52-4b6d-4f80-9a1b-2c3d4e5f6a80',
  kind: 'collection',
  apiKey: 'promoNote',
  pluralApiKey: 'promoNotes',
  label: 'Promo note',
  fields: [{ id: '7a3c1e52-4b6d-4f80-9a1b-2c3d4e5f6a81', apiKey: 'title', label: 'Title', type: 'string' }],
};
/** On both instances under the same stable ID, labeled differently here. */
const PAGE_MODEL = {
  id: '7a3c1e52-4b6d-4f80-9a1b-2c3d4e5f6a90',
  kind: 'collection',
  apiKey: 'promoPage',
  pluralApiKey: 'promoPages',
  label: 'Promo page',
  fields: [{ id: '7a3c1e52-4b6d-4f80-9a1b-2c3d4e5f6a91', apiKey: 'title', label: 'Title', type: 'string' }],
};
const PAGE_LABEL_HERE = 'Promo page (here)';
const NOTE_SET = 'Event notes';
const NOTE_TITLE = 'Doors open at six';
const PAGE_SET = 'Page copy';
const PAGE_TITLE = 'About the launch';
const SHIP_TIMEOUT_MS = 60_000;
const POLL_MS = 250;

let page: Page;
let upstream: Upstream;
let exportToken = '';
let entryId = '';
/** The upstream's set the first tests pull. */
let launchSetId = '';
/** The set the first pull created here. */
let arrivedSetId = '';
const pageErrors: string[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Ships a set on the upstream and waits until it has shipped (a schema change ships through a job). */
const shipOnUpstream = async (setId: string) => {
  const set = (await (await upstream.request.get(`/api/admin/change-sets/${setId}`)).json()) as {
    version: number;
  };
  await upstreamRequest(upstream, 'POST', `/change-sets/${setId}/ship`, {
    expectedVersion: set.version,
    acknowledgeBreaking: true,
    acknowledgeDestructive: true,
  });
  const deadline = Date.now() + SHIP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const now = (await (await upstream.request.get(`/api/admin/change-sets/${setId}`)).json()) as {
      status: string;
      error: { message: string } | null;
    };
    if (now.status === 'shipped') {
      return;
    }
    if (now.status === 'failed') {
      throw new Error(`The upstream set failed to ship: ${now.error?.message ?? ''}`);
    }
    await sleep(POLL_MS);
  }
  throw new Error('The upstream set did not ship in time');
};

/** On the upstream: a set that publishes a new entry of `modelKey`, shipped. Returns the entry's ID. */
const shipEntryOnUpstream = async (setTitle: string, modelKey: string, title: string) => {
  const entry = await upstreamRequest<{ id: string }>(upstream, 'POST', `/content/${modelKey}`, {
    data: { title },
  });
  const set = await upstreamRequest<{ id: string }>(upstream, 'POST', '/change-sets', { title: setTitle });
  await upstreamRequest(upstream, 'POST', `/change-sets/${set.id}/items`, {
    modelKey,
    entryId: entry.id,
    action: 'publish',
  });
  await shipOnUpstream(set.id);
  return entry.id;
};

/** Changes → Incoming → the set's dry run. */
const openDryRun = async (setTitle: string) => {
  await page.goto(`${ADMIN_URL}changes`);
  await page.getByRole('link', { name: `Incoming from ${ENVIRONMENT}` }).click();
  await page
    .getByRole('row', { name: new RegExp(setTitle) })
    .getByRole('button', { name: `Dry run “${setTitle}”` })
    .click();
  const dryRun = page.getByRole('region', { name: `Dry run: “${setTitle}”` });
  await expect(dryRun).toBeVisible({ timeout: 30_000 });
  return dryRun;
};

/** Pull from the open dry run, open the arrived set, and ship it here. */
const pullAndShip = async (setTitle: string) => {
  await page.getByRole('button', { name: 'Pull', exact: true }).click();
  const pull = page.getByRole('region', { name: `Pull of “${setTitle}”` });
  await expect(
    pull.getByText('Pulled as an open change set. Review and ship it on this workspace.'),
  ).toBeVisible({ timeout: 60_000 });
  await pull.getByRole('link', { name: 'Open change set' }).click();
  await expect(page.getByRole('heading', { level: 1, name: setTitle })).toBeVisible();
  await page.getByRole('button', { name: 'Ship', exact: true }).click();
  await page
    .getByRole('alertdialog', { name: `Ship “${setTitle}”?` })
    .getByRole('button', { name: 'Ship' })
    .click();
  await expect(page.getByText(/^Shipped as v\d+ by /)).toBeVisible({ timeout: SHIP_TIMEOUT_MS });
};

test.beforeAll(async ({ browser }) => {
  upstream = await startUpstream(UPSTREAM_OWNER);
  // The upstream: the model, a read token that can only export, and a shipped set that adds a field and
  // publishes a new entry.
  const created = await upstreamRequest<{ version: number }>(upstream, 'POST', '/models', {
    definition: MODEL,
  });
  const role = await upstreamRequest<{ id: string }>(upstream, 'POST', '/roles', {
    key: 'pull-only',
    name: 'Pull only',
    kind: 'admin',
    permissions: [{ action: 'changes.export', modelId: null, condition: null, fieldIds: null }],
  });
  exportToken = (
    await upstreamRequest<{ token: string }>(upstream, 'POST', '/tokens', {
      name: 'Target pulls',
      roleId: role.id,
    })
  ).token;
  const entry = await upstreamRequest<{ id: string }>(upstream, 'POST', `/content/${MODEL_KEY}`, {
    data: { title: ENTRY_TITLE },
  });
  entryId = entry.id;
  const set = await upstreamRequest<{ id: string }>(upstream, 'POST', '/change-sets', { title: SET_TITLE });
  launchSetId = set.id;
  await upstreamRequest(upstream, 'PUT', `/change-sets/${set.id}/schema/${MODEL.id}`, {
    category: 'model',
    definition: { ...MODEL, fields: [...MODEL.fields, SUMMARY_FIELD] },
    baseVersion: created.version,
  });
  await upstreamRequest(upstream, 'POST', `/change-sets/${set.id}/items`, {
    modelKey: MODEL_KEY,
    entryId,
    action: 'publish',
  });
  await shipOnUpstream(set.id);

  // This instance: the same model, so the set's field lands on it.
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await signInAsOwner(page);
  await adminRequest(page.request, 'POST', '/models', { definition: MODEL });
  await adminRequest(page.request, 'POST', '/models', {
    definition: { ...PAGE_MODEL, label: PAGE_LABEL_HERE },
  });
});

test.afterEach(() => {
  expect(pageErrors.splice(0)).toEqual([]);
});

test.afterAll(async () => {
  await page?.context().close();
  await upstream?.stop();
});

test('an environment is created with a read token and tested against the upstream', async () => {
  await page.goto(`${ADMIN_URL}publishing/environments`);
  await expect(page.getByText('No environments yet')).toBeVisible();
  await page.getByRole('button', { name: 'New environment' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'New environment' });
  await sheet.getByRole('textbox', { name: 'Name' }).fill(ENVIRONMENT);
  await sheet.getByRole('textbox', { name: 'Upstream URL' }).fill(upstream.url);
  await sheet.getByRole('textbox', { name: 'Upstream workspace' }).fill('default');
  await sheet.getByLabel('Read token', { exact: true }).fill(exportToken);
  await sheet.getByRole('switch', { name: 'Allow private network addresses' }).click();
  await sheet.getByRole('button', { name: 'Create' }).click();
  await expect(sheet).toBeHidden();

  const card = page.getByRole('region', { name: ENVIRONMENT });
  await expect(card.getByText('Stored')).toBeVisible();
  await card.getByRole('button', { name: 'Test' }).click();
  await expect(card.getByText('Ready to pull', { exact: true })).toBeVisible();
  await expect(card.getByText('Token limited to pulling: passed')).toBeVisible();
  await captureScreen(page, 'promotion-01-environments', BOTH);
});

test('Changes links to Incoming, and the dry run shows the field and the entry the set brings', async () => {
  await page.goto(`${ADMIN_URL}changes`);
  await page.getByRole('link', { name: `Incoming from ${ENVIRONMENT}` }).click();
  await expect(page.getByRole('heading', { level: 1, name: `Incoming from ${ENVIRONMENT}` })).toBeVisible();
  const row = page.getByRole('row', { name: new RegExp(SET_TITLE) });
  await expect(row.getByText('Not pulled')).toBeVisible();
  await expect(row.getByText('1 entry · 1 schema change')).toBeVisible();
  await captureScreen(page, 'promotion-02-incoming', BOTH);

  await row.getByRole('button', { name: `Dry run “${SET_TITLE}”` }).click();
  const dryRun = page.getByRole('region', { name: `Dry run: “${SET_TITLE}”` });
  await expect(dryRun).toBeVisible({ timeout: 30_000 });
  const model = page.getByRole('region', { name: 'Promo article' });
  await expect(model.getByText('Changed')).toBeVisible();
  await expect(model.getByRole('list', { name: /Promo article/ })).toContainText('Summary');
  // The plan names the entry by its title.
  const entry = page.getByRole('region', { name: ENTRY_TITLE });
  await expect(entry.getByText('New')).toBeVisible();
  await expect(dryRun.getByText('It arrives as an open change set; you ship it here.')).toBeVisible();
  await captureScreen(page, 'promotion-03-dry-run', BOTH);
});

test('the pull runs to its end and the arrived set says where it came from', async () => {
  await page.getByRole('button', { name: 'Pull', exact: true }).click();
  const pull = page.getByRole('region', { name: `Pull of “${SET_TITLE}”` });
  await expect(
    pull.getByText('Pulled as an open change set. Review and ship it on this workspace.'),
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('row', { name: new RegExp(SET_TITLE) }).getByText('Pulled')).toBeVisible();
  await captureScreen(page, 'promotion-04-pulled', BOTH);

  await pull.getByRole('link', { name: 'Open change set' }).click();
  await expect(page.getByRole('heading', { level: 1, name: SET_TITLE })).toBeVisible();
  arrivedSetId = new URL(page.url()).pathname.split('/').at(-1) ?? '';
  const banner = page.getByRole('status').filter({ hasText: 'Pulled from' });
  await expect(banner).toContainText(`Pulled from ${ENVIRONMENT}, workspace default`);
  await expect(banner).toContainText(`“${SET_TITLE}”, shipped there as snapshot`);
  const item = page.getByRole('region', { name: ENTRY_TITLE });
  await expect(item.getByText('Pulled', { exact: true })).toBeVisible();
  // The entry is new here: the ship creates it, so there is no entry to open yet.
  await expect(item.getByText('Not live')).toBeVisible();
  await expect(item.getByRole('link', { name: 'Open' })).toHaveCount(0);
  await captureScreen(page, 'promotion-05-arrived', BOTH);
});

test('the arrived set ships here: the field and the entry are live', async () => {
  const ship = page.getByRole('button', { name: 'Ship', exact: true });
  await expect(ship).toBeEnabled();
  await ship.click();
  await page
    .getByRole('alertdialog', { name: `Ship “${SET_TITLE}”?` })
    .getByRole('button', { name: 'Ship' })
    .click();
  await expect(page.getByText(/^Shipped as v\d+ by /)).toBeVisible({ timeout: SHIP_TIMEOUT_MS });
  await captureScreen(page, 'promotion-06-shipped', BOTH);

  const published = await page.request.get(`${ADMIN_API}/content/${MODEL_KEY}/${entryId}`);
  expect(published.ok(), await published.text()).toBe(true);
  // The ship created the entry: the item now links to it, and the link opens its editor.
  const item = page.getByRole('region', { name: ENTRY_TITLE });
  await item.getByRole('link', { name: 'Open' }).click();
  await expect(page).toHaveURL(new RegExp(`/content/${MODEL_KEY}/${entryId}`));
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue(ENTRY_TITLE);
  await page.goto(`${ADMIN_URL}changes`);
  await page.getByRole('link', { name: `Incoming from ${ENVIRONMENT}` }).click();
  await expect(
    page.getByRole('row', { name: new RegExp(SET_TITLE) }).getByText('Shipped here'),
  ).toBeVisible();
  // The list links a pulled set instead of offering its dry run. Through a second environment to the same
  // upstream (no pull of its own), the set's dry run says it is already pulled here, links it, and offers no
  // pull.
  const second = await adminRequest(page.request, 'POST', '/environments', {
    name: `${ENVIRONMENT} again`,
    url: upstream.url,
    upstreamSiteKey: 'default',
    token: exportToken,
    allowPrivateNetwork: true,
  });
  const { id: secondId } = (await second.json()) as { id: string };
  await page.goto(`${ADMIN_URL}changes/incoming/${secondId}?set=${launchSetId}`);
  const dryRun = page.getByRole('region', { name: `Dry run: “${SET_TITLE}”` });
  await expect(dryRun.getByText('Already pulled')).toBeVisible({ timeout: 30_000 });
  await expect(dryRun.getByRole('link', { name: 'Open change set' })).toBeVisible();
  await expect(dryRun.getByRole('button', { name: 'Pull', exact: true })).toBeDisabled();
  // One environment again: Changes keeps its single Incoming link for the tests below.
  await adminRequest(page.request, 'DELETE', `/environments/${secondId}`);
});

test('a content type created live upstream arrives with the entry that needs it and is created here', async () => {
  await upstreamRequest(upstream, 'POST', '/models', { definition: NOTE_MODEL });
  const noteId = await shipEntryOnUpstream(NOTE_SET, NOTE_MODEL.apiKey, NOTE_TITLE);

  await openDryRun(NOTE_SET);
  const model = page.getByRole('region', { name: NOTE_MODEL.label });
  await expect(model.getByText('New', { exact: true })).toBeVisible();
  await expect(
    model.getByText("Needed by this set's entries. The set itself doesn't change it."),
  ).toBeVisible();
  await expect(
    page.getByRole('region', { name: NOTE_TITLE }).getByText('New', { exact: true }),
  ).toBeVisible();
  await captureScreen(page, 'promotion-07-dependency-created', BOTH);

  await pullAndShip(NOTE_SET);
  const created = await page.request.get(`${ADMIN_API}/models/${NOTE_MODEL.id}`);
  expect(created.ok(), await created.text()).toBe(true);
  const published = await page.request.get(`${ADMIN_API}/content/${NOTE_MODEL.apiKey}/${noteId}`);
  expect(published.ok(), await published.text()).toBe(true);
});

test("a content type that differs here is replaced with the upstream's version once chosen", async () => {
  await upstreamRequest(upstream, 'POST', '/models', { definition: PAGE_MODEL });
  await shipEntryOnUpstream(PAGE_SET, PAGE_MODEL.apiKey, PAGE_TITLE);

  await openDryRun(PAGE_SET);
  const model = page.getByRole('region', { name: PAGE_MODEL.label });
  await expect(model.getByText('Conflict', { exact: true })).toBeVisible();
  await expect(model.getByText(/This workspace's version is different/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pull', exact: true })).toBeDisabled();
  await model.getByRole('checkbox', { name: "Use the upstream's version" }).click();
  // The dry run runs again with the choice: the definition now reads as changed by the arrived set.
  await expect(model.getByText("The arrived set updates it to the upstream's version.")).toBeVisible({
    timeout: 30_000,
  });
  await expect(model.getByText('Changed', { exact: true })).toBeVisible();
  await expect(model.getByRole('checkbox', { name: "Use the upstream's version" })).toBeChecked();
  await expect(page.getByText(/Replaces 1 definition with the upstream's version\./)).toBeVisible();
  await captureScreen(page, 'promotion-08-dependency-differs', BOTH);

  await pullAndShip(PAGE_SET);
  const updated = await page.request.get(`${ADMIN_API}/models/${PAGE_MODEL.id}`);
  expect(updated.ok(), await updated.text()).toBe(true);
  expect(((await updated.json()) as { definition: { label: string } }).definition.label).toBe(
    PAGE_MODEL.label,
  );
});

// ---- States the two-server run does not produce, answered by routed responses shaped as the route schemas ----

const MOCK_SET = { id: randomUUID(), title: 'Spring sale' };
const MOCK_ENTRY_ID = randomUUID();

const environmentIdOf = async (name: string) => {
  const environments = (await (await page.request.get(`${ADMIN_API}/environments`)).json()) as Array<{
    id: string;
    name: string;
  }>;
  const environment = environments.find((candidate) => candidate.name === name);
  if (!environment) {
    throw new Error(`No environment named ${name}`);
  }
  return environment.id;
};

/** A dry run with nothing in the way: one new entry. */
const readyPlan = () => ({
  ...dryRunBody({
    upstreamUrl: upstream.url,
    set: MOCK_SET,
    entries: [
      planEntry({
        entryId: MOCK_ENTRY_ID,
        modelId: MODEL.id,
        modelApiKey: MODEL_KEY,
        title: 'Sale banner',
        status: 'added',
        reason: null,
        detail: null,
        targetPin: pinOf('0'),
      }),
    ],
  }),
  conflicts: 0,
  ok: true,
});

test('a dry run the upstream rate limits, or that runs too long, says so in plain words', async () => {
  const environmentId = await environmentIdOf(ENVIRONMENT);
  let answer = {
    status: 429,
    body: errorBody('PROMOTION_UPSTREAM_BUSY', 'Busy', { status: 429, retryAfter: 1 }),
  };
  const unroute = await routeIncoming(page, environmentId, { set: MOCK_SET, dryRun: () => answer });
  const open = () => page.goto(`${ADMIN_URL}changes/incoming/${environmentId}?set=${MOCK_SET.id}`);

  await open();
  await expect(page.getByText('The upstream is rate limiting. Try again in 1 second.')).toBeVisible();
  await captureScreen(page, 'final-upstream-busy-1');

  answer = {
    status: 429,
    body: errorBody('PROMOTION_UPSTREAM_BUSY', 'Busy', { status: 429, retryAfter: 30 }),
  };
  await open();
  await expect(page.getByText('The upstream is rate limiting. Try again in 30 seconds.')).toBeVisible();
  await captureScreen(page, 'final-upstream-busy-30');

  answer = { status: 504, body: errorBody('PROMOTION_DRY_RUN_TIMEOUT', 'Timed out') };
  await open();
  await expect(page.getByText('The dry run took too long and was stopped.', { exact: false })).toBeVisible();
  await captureScreen(page, 'final-dry-run-timeout');
  await unroute();
});

test('a dry run counts entries the caller cannot read, and offers to run again past an out-of-date choice', async () => {
  const environmentId = await environmentIdOf(ENVIRONMENT);
  const body = dryRunBody({
    upstreamUrl: upstream.url,
    set: MOCK_SET,
    definitions: [staleDefinition(PAGE_MODEL)],
    entries: [
      planEntry({
        entryId: randomUUID(),
        modelId: randomUUID(),
        modelApiKey: null,
        title: null,
        status: 'restricted',
        reason: null,
        detail: null,
        targetPin: null,
      }),
      planEntry({
        entryId: MOCK_ENTRY_ID,
        modelId: MODEL.id,
        modelApiKey: MODEL_KEY,
        title: 'Sale banner',
        status: 'conflict',
        reason: 'staleOverwrite',
        detail: 'the overwrite choice is out of date',
        targetPin: pinOf('c'),
      }),
    ],
    refused: [
      {
        kind: 'model',
        id: null,
        apiKey: null,
        action: 'read',
        message: 'Pulling needs a read grant on every field of every entry the change set touches here',
      },
    ],
  });
  const unroute = await routeIncoming(page, environmentId, {
    set: MOCK_SET,
    dryRun: () => ({ status: 200, body }),
  });
  await page.goto(`${ADMIN_URL}changes/incoming/${environmentId}?set=${MOCK_SET.id}`);
  const dryRun = page.getByRole('region', { name: `Dry run: “${MOCK_SET.title}”` });
  await expect(dryRun.getByText("1 entry of a type you can't read in full")).toBeVisible();
  await expect(
    dryRun.getByText('Pulling needs read access to every field of every entry this set touches here.'),
  ).toBeVisible();
  const entry = page.getByRole('region', { name: 'Sale banner' });
  await expect(entry.getByText('This changed since the dry run. Run it again.')).toBeVisible();
  await expect(entry.getByRole('button', { name: 'Run again' })).toBeVisible();
  const definition = page.getByRole('region', { name: `${PAGE_MODEL.label} (upstream)` });
  await expect(definition.getByText('This changed since the dry run. Run it again.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pull', exact: true })).toBeDisabled();
  await captureScreen(page, 'final-dry-run-restricted-stale');
  await unroute();
});

test('a pull over the staged files limit says how much it would add and what is held', async () => {
  const environmentId = await environmentIdOf(ENVIRONMENT);
  const unroute = await routeIncoming(page, environmentId, {
    set: MOCK_SET,
    dryRun: () => ({ status: 200, body: readyPlan() }),
  });
  const pullRoute = /\/api\/admin\/promotions$/;
  await page.route(pullRoute, (route) =>
    fulfillJson(
      route,
      413,
      errorBody('PROMOTION_STAGED_LIMIT', 'Too much staged', {
        adding: 2_000_000,
        held: 9_500_000,
        limit: 10_000_000,
      }),
    ),
  );
  await page.goto(`${ADMIN_URL}changes/incoming/${environmentId}?set=${MOCK_SET.id}`);
  await page.getByRole('button', { name: 'Pull', exact: true }).click();
  const dryRun = page.getByRole('region', { name: `Dry run: “${MOCK_SET.title}”` });
  await expect(
    dryRun.getByText(
      "This pull would copy 2 MB of files, and pulled sets that haven't shipped already hold 9.5 MB of the 10 MB this workspace allows.",
      { exact: false },
    ),
  ).toBeVisible();
  await captureScreen(page, 'final-staged-limit');
  await page.unroute(pullRoute);
  await unroute();
});

test('a refused pull shows its counts and points to the dry run; an empty one has nothing to change', async () => {
  const environmentId = await environmentIdOf(ENVIRONMENT);
  let pulls = [
    promotionBody({
      environmentId,
      environmentName: ENVIRONMENT,
      set: MOCK_SET,
      status: 'refused',
      plan: planSummary({ conflicts: 2, restrictedEntries: 3 }),
    }),
  ];
  const unroute = await routeIncoming(page, environmentId, {
    set: MOCK_SET,
    dryRun: () => ({ status: 200, body: readyPlan() }),
    get promotions() {
      return pulls;
    },
  });
  await page.goto(`${ADMIN_URL}changes/incoming/${environmentId}?set=${MOCK_SET.id}`);
  const status = page.getByRole('region', { name: `Pull of “${MOCK_SET.title}”` });
  await expect(status.getByText('The pull found 2 conflicts.')).toBeVisible();
  await expect(status.getByText("3 entries of types you can't read in full")).toBeVisible();
  await expect(status.getByRole('link', { name: 'Run the dry run again' })).toBeVisible();
  await captureScreen(page, 'final-refused-pull');

  pulls = [
    promotionBody({
      environmentId,
      environmentName: ENVIRONMENT,
      set: MOCK_SET,
      status: 'done',
      plan: planSummary({ conflicts: 0, restrictedEntries: 0 }),
      nothingToChange: true,
    }),
  ];
  await page.reload();
  await expect(status.getByText('Nothing to change here')).toBeVisible();
  await expect(status.getByRole('link', { name: 'Open change set' })).toHaveCount(0);
  await expect(
    page.getByRole('row', { name: new RegExp(MOCK_SET.title) }).getByText('Nothing to change here'),
  ).toBeVisible();
  await captureScreen(page, 'final-nothing-to-change');
  await unroute();
});

test('a token variable the server refuses is explained under the token field', async () => {
  const create = /\/api\/admin\/environments$/;
  await page.route(create, (route) =>
    route.request().method() === 'POST'
      ? fulfillJson(
          route,
          400,
          errorBody(
            'SECRET_ENV_NOT_ALLOWED',
            'The read token cannot come from SHAPIO_UPSTREAM_TOKEN_SALE for this URL',
            {
              secret: 'token',
              variable: 'SHAPIO_UPSTREAM_TOKEN_SALE',
            },
          ),
        )
      : route.fallback(),
  );
  await page.goto(`${ADMIN_URL}publishing/environments`);
  await page.getByRole('button', { name: 'New environment' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'New environment' });
  await sheet.getByRole('textbox', { name: 'Name' }).fill('Sale');
  await sheet.getByRole('textbox', { name: 'Upstream URL' }).fill(upstream.url);
  await sheet.getByRole('textbox', { name: 'Upstream workspace' }).fill('default');
  await sheet.getByLabel('Read token', { exact: true }).fill('${ENV:SHAPIO_UPSTREAM_TOKEN_SALE}');
  await sheet.getByRole('switch', { name: 'Allow private network addresses' }).click();
  await sheet.getByRole('button', { name: 'Create' }).click();
  const token = sheet.getByLabel('Read token', { exact: true });
  await expect(token).toHaveAttribute('aria-invalid', 'true');
  await expect(sheet.getByText(/The server operator must set all three, with the same NAME/)).toBeVisible();
  await captureScreen(page, 'final-token-refused');
  await page.unroute(create);
});

test('a ship refused because entries moved here lists them, and counts the ones the shipper cannot see', async () => {
  const local = (await (
    await adminRequest(page.request, 'POST', `/content/${MODEL_KEY}`, { data: { title: 'Local note' } })
  ).json()) as { id: string };
  const set = (await (
    await adminRequest(page.request, 'POST', '/change-sets', { title: 'Local fixes' })
  ).json()) as { id: string };
  await adminRequest(page.request, 'POST', `/change-sets/${set.id}/items`, {
    modelKey: MODEL_KEY,
    entryId: local.id,
    action: 'publish',
  });
  const detail = (await (await page.request.get(`${ADMIN_API}/change-sets/${set.id}`)).json()) as {
    items: Array<{ id: string }>;
  };
  const ship = new RegExp(`/api/admin/change-sets/${set.id}/ship$`);
  await page.route(ship, (route) =>
    fulfillJson(
      route,
      409,
      errorBody('PROMOTION_TARGET_MOVED', 'Entries changed here since the pull', {
        items: [
          { itemId: detail.items[0]!.id, entryId: local.id, locale: 'en' },
          { itemId: randomUUID(), entryId: MOCK_ENTRY_ID, locale: 'de' },
        ],
        hidden: 3,
      }),
    ),
  );
  await page.goto(`${ADMIN_URL}changes/${set.id}`);
  await page.getByRole('button', { name: 'Ship', exact: true }).click();
  await page
    .getByRole('alertdialog', { name: 'Ship “Local fixes”?' })
    .getByRole('button', { name: 'Ship' })
    .click();
  const moved = page.getByRole('list', { name: 'Entries that changed here' });
  await expect(moved).toContainText('Local note (en)');
  await expect(moved).toContainText('Untitled (de)');
  await expect(moved).not.toContainText(MOCK_ENTRY_ID);
  await expect(moved).toContainText("and 3 more you can't see");
  await captureScreen(page, 'final-target-moved');
  await page.unroute(ship);
});

test('the pulled banner says how much of the copied files the set holds until it ships', async () => {
  const detail = new RegExp(`/api/admin/change-sets/${arrivedSetId}$`);
  await page.route(detail, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    // The server keeps staged bytes only while a pulled set is open, so answer as the set was before it shipped.
    await route.fulfill({
      response,
      json: {
        ...body,
        status: 'open',
        shipPhase: null,
        shippedAt: null,
        shippedSnapshot: null,
        schemaVersionAfter: null,
        shippedBy: null,
        stagedMediaBytes: 2_400_000,
      },
    });
  });
  await page.goto(`${ADMIN_URL}changes/${arrivedSetId}`);
  const banner = page.getByRole('status').filter({ hasText: 'Pulled from' });
  await expect(banner).toContainText('It holds 2.4 MB of copied files until it ships.');
  await captureScreen(page, 'final-staged-banner');
  await page.unroute(detail);
});
