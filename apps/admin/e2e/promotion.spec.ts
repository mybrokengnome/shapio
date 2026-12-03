import { expect, test, type Page } from '@playwright/test';
import { captureScreen } from './support/capture';
import { ADMIN_URL } from './support/constants';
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
