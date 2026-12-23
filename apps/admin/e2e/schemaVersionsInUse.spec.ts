import { expect, test, type Page } from '@playwright/test';
import { captureScreen } from './support/capture';
import { ADMIN_URL, E2E_BASE_PATH, E2E_ORIGIN } from './support/constants';
import { ADMIN_API, adminRequest, signInAsOwner } from './support/session';

/**
 * Schema versions in use on Live: a token that names an older schema version is listed at that version with
 * its name and request count, and the current version is marked. Captured at 1440 and 390 in light and dark
 * with axe.
 */
test.describe.configure({ mode: 'serial' });

const MODEL_KEY = 'versionUseNote';
const ROUTE_KEY = 'versionUseNotes';
const TOKEN_NAME = 'Old kiosk build';
const BOTH = { viewports: ['desktop', 'phone'] } as const;
/** Usage counters are flushed every 30s (USAGE_FLUSH_INTERVAL_MS default). */
const USAGE_FLUSH_WAIT_MS = 45_000;

let page: Page;
const pageErrors: string[] = [];
let olderVersion = 0;

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await signInAsOwner(page);
  const model = await adminRequest(page.request, 'POST', '/models', {
    definition: {
      kind: 'collection',
      apiKey: MODEL_KEY,
      pluralApiKey: ROUTE_KEY,
      label: 'Version use note',
      fields: [{ apiKey: 'title', label: 'Title', type: 'string' }],
    },
  });
  const modelId = ((await model.json()) as { definitionId: string }).definitionId;
  const role = await adminRequest(page.request, 'POST', '/roles', {
    key: 'version-use-reader',
    name: 'Version use reader',
    kind: 'delivery',
    permissions: [{ action: 'read', modelId, condition: null, fieldIds: null }],
  });
  const roleId = ((await role.json()) as { id: string }).id;
  const created = await adminRequest(page.request, 'POST', '/tokens', { name: TOKEN_NAME, roleId });
  const token = ((await created.json()) as { token: string }).token;
  const delivery = (path: string) =>
    page.request.get(`${E2E_ORIGIN}${E2E_BASE_PATH}/api/${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  const current = await delivery('snapshots/current');
  const versionToken = ((await current.json()) as { schemaVersionToken: string }).schemaVersionToken;
  olderVersion = Number(versionToken.split(':')[1]);
  // The schema moves on, live; the kiosk keeps naming the version it was built against.
  await adminRequest(page.request, 'POST', '/models', {
    definition: {
      kind: 'collection',
      apiKey: 'versionUseTopic',
      label: 'Version use topic',
      fields: [{ apiKey: 'name', label: 'Name', type: 'string' }],
    },
  });
  for (let count = 0; count < 3; count += 1) {
    const read = await delivery(`content/${ROUTE_KEY}?schemaVersion=${encodeURIComponent(versionToken)}`);
    expect(read.ok(), await read.text()).toBe(true);
  }
});

test.afterAll(async () => {
  expect(pageErrors).toEqual([]);
  await page.context().close();
});

test('lists the older version a token still asks for, with its name and requests', async () => {
  await expect
    .poll(
      async () => {
        const response = await page.request.get(`${ADMIN_API}/usage/schema-versions`);
        const body = (await response.json()) as {
          versions: Array<{ schemaVersion: number; readers: Array<{ tokenName?: string }> }>;
        };
        return body.versions
          .find((version) => version.schemaVersion === olderVersion)
          ?.readers.some((reader) => reader.tokenName === TOKEN_NAME);
      },
      { timeout: USAGE_FLUSH_WAIT_MS, intervals: [2_000] },
    )
    .toBe(true);

  await page.goto(`${ADMIN_URL}live`);
  const card = page.getByRole('region', { name: 'Schema versions in use' });
  await expect(card).toBeVisible();
  const row = card.locator(`[data-schema-version="${olderVersion}"]`);
  await expect(row.getByRole('link', { name: TOKEN_NAME })).toHaveAttribute(
    'href',
    /\/settings\/api-tokens$/,
  );
  await expect(row).toContainText('3 requests');
  await expect(row.getByText('Current')).toHaveCount(0);
  await row.scrollIntoViewIfNeeded();
  await captureScreen(page, 'schema-versions-in-use-01', BOTH);

  await card.getByRole('button', { name: 'More about Schema versions in use' }).click();
  await expect(
    page.locator('[data-slot=popover-content]').getByText(/Versions not listed were not requested/),
  ).toBeVisible();
  await captureScreen(page, 'schema-versions-in-use-02-hint');
  await page.keyboard.press('Escape');
});
