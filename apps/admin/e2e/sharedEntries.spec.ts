import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { BUILT_IN_WORKSPACE } from './support/accounts';
import { captureScreen } from './support/capture';
import { ADMIN_URL } from './support/constants';
import { entryDocument } from './support/entryDocument';
import { signInAsOwner } from './support/session';
import { siteApi } from './support/sites';

/**
 * Shared entries (plan shared-content, D10) against the real API: a shared content type gets a home workspace
 * in the builder; another workspace lists the home's published entries read-only with a link to edit them
 * there, and links its own post to one through the relation picker; the home then can't delete the linked
 * entry and says how many entries of other workspaces link to it. Captured in light and dark with axe.
 * Everything it creates is removed at the end, so the specs after it see one workspace again.
 */
test.describe.configure({ mode: 'serial' });

const BLOG = { key: 'blog', name: 'Blog' };
const AUTHOR = { key: 'sharedAuthor', plural: 'sharedAuthors', label: 'Author' };
const POST = { key: 'blogArticle', plural: 'blogArticles', label: 'Article' };
const ADA = 'Mary Shelley';
const GRACE = 'Grace Hopper';
const BOTH = { viewports: ['desktop', 'phone'] } as const;
const DESKTOP = { viewports: ['desktop'] } as const;
const FROM_HOME = `From ${BUILT_IN_WORKSPACE}`;

let page: Page;
let authorId = '';
let postModelId = '';
let blogId = '';
let adaId = '';
let graceId = '';
let articleId = '';
const pageErrors: string[] = [];

const onMain = () => siteApi(page.request);
const onBlog = () => siteApi(page.request, BLOG.key);
const blogUrl = (path: string) => `${ADMIN_URL}s/${BLOG.key}/${path}`;
const mainUrl = (path: string) => `${ADMIN_URL}s/default/${path}`;

const deleteDefinition = async (api: ReturnType<typeof siteApi>, path: string) => {
  const found = await api.fetch('GET', path);
  if (found.ok()) {
    const { version } = (await found.json()) as { version: number };
    await api.send('DELETE', `${path}?expectedVersion=${version}&acknowledgeBreaking=true`);
  }
};

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await signInAsOwner(page);
  blogId = (await onMain().send<{ id: string }>('POST', '/sites', BLOG)).id;
  // Shared with every workspace; its entries are the built-in workspace's until it becomes their home.
  const name = randomUUID();
  authorId = (
    await onMain().send<{ definitionId: string }>('POST', '/models', {
      scope: 'network',
      definition: {
        kind: 'collection',
        apiKey: AUTHOR.key,
        pluralApiKey: AUTHOR.plural,
        label: AUTHOR.label,
        display: { titleFieldId: name },
        fields: [{ id: name, apiKey: 'name', label: 'Name', type: 'string', required: true }],
      },
    })
  ).definitionId;
  for (const author of [ADA, GRACE]) {
    const entry = await onMain().send<{ id: string }>('POST', `/content/${AUTHOR.key}`, {
      data: { name: author },
    });
    await onMain().send('POST', `/content/${AUTHOR.key}/${entry.id}/publish`, {});
    if (author === ADA) {
      adaId = entry.id;
    } else {
      graceId = entry.id;
    }
  }
  // The blog's own type, linking to the shared authors; a form, so the relation is on the page.
  const title = randomUUID();
  postModelId = (
    await onBlog().send<{ definitionId: string }>('POST', '/models', {
      definition: {
        kind: 'collection',
        apiKey: POST.key,
        pluralApiKey: POST.plural,
        label: POST.label,
        display: { layout: 'form', titleFieldId: title },
        fields: [
          { id: title, apiKey: 'title', label: 'Title', type: 'string', required: true },
          {
            id: randomUUID(),
            apiKey: 'author',
            label: 'Author',
            type: 'relation',
            settings: { target: authorId, cardinality: 'one' },
          },
        ],
      },
    })
  ).definitionId;
});

test.afterEach(() => {
  expect(pageErrors.splice(0)).toEqual([]);
});

test.afterAll(async () => {
  if (articleId) {
    await onBlog().send('DELETE', `/content/${POST.key}/${articleId}`);
  }
  if (postModelId) {
    await deleteDefinition(onBlog(), `/models/${postModelId}`);
  }
  if (authorId) {
    const author = await onMain().fetch('GET', `/models/${authorId}`);
    if (author.ok()) {
      const { version, home } = (await author.json()) as { version: number; home: unknown };
      if (home) {
        await onMain().send('PUT', `/models/${authorId}/home`, { siteId: null, version });
      }
    }
    for (const entryId of [adaId, graceId].filter(Boolean)) {
      await onMain().fetch('DELETE', `/content/${AUTHOR.key}/${entryId}`);
    }
    await deleteDefinition(onMain(), `/models/${authorId}`);
  }
  if (blogId) {
    await onMain().send('DELETE', `/sites/${blogId}`);
  }
  await page.context().close();
});

test('the builder gives a shared content type a home workspace, and the network list shows it', async () => {
  await page.goto(mainUrl(`content/${AUTHOR.key}?tab=structure`));
  const settings = page.getByRole('button', { name: 'Model settings' });
  if ((await settings.getAttribute('aria-expanded')) !== 'true') {
    await settings.click();
  }
  const section = page
    .locator('section:not([data-slot])')
    .filter({ has: page.getByRole('heading', { name: 'Shared entries', exact: true }) });
  await expect(section).toBeVisible();
  const entries = section.getByRole('combobox', { name: 'Entries' });
  await expect(entries).toHaveText('Each workspace has its own');
  await entries.click();
  await page.getByRole('option', { name: `Shared from ${BUILT_IN_WORKSPACE}` }).click();
  await section.getByRole('button', { name: 'Apply' }).click();
  const confirm = page.getByRole('alertdialog', {
    name: `Share entries of ${AUTHOR.label} from ${BUILT_IN_WORKSPACE}?`,
  });
  await expect(confirm).toContainText('Every other workspace reads the published ones');
  await captureScreen(page, 'shared-entries-01-builder-confirm', DESKTOP);
  await confirm.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Home workspace saved.').first()).toBeVisible();
  await expect(entries).toHaveText(`Shared from ${BUILT_IN_WORKSPACE}`);
  const saved = await onMain().get<{ home: { key: string } | null }>(`/models/${authorId}`);
  expect(saved.home?.key).toBe('default');
  await section.scrollIntoViewIfNeeded();
  await captureScreen(page, 'shared-entries-02-builder', DESKTOP);

  await page.goto(`${ADMIN_URL}network/content-types`);
  const row = page.getByRole('row').filter({ hasText: AUTHOR.label });
  await expect(row).toContainText(BUILT_IN_WORKSPACE);
  await expect(page.getByRole('columnheader', { name: 'Home workspace' })).toBeVisible();
  await captureScreen(page, 'shared-entries-03-network-content-types', BOTH);
});

test('another workspace lists the published shared entries read-only, with a link to their home', async () => {
  await page.goto(blogUrl(`content/${AUTHOR.key}`));
  await expect(page.getByRole('heading', { level: 1, name: AUTHOR.label })).toBeVisible();
  const main = page.getByRole('main');
  await expect(main.getByText(FROM_HOME, { exact: true })).toBeVisible();
  await expect(main.getByText(`These entries are edited in ${BUILT_IN_WORKSPACE}.`)).toBeVisible();
  const ada = main.getByRole('link', { name: ADA });
  await expect(ada).toHaveAttribute('href', new RegExp(`/s/default/content/${AUTHOR.key}/${adaId}$`));
  await expect(main.getByRole('link', { name: GRACE })).toBeVisible();
  // Nothing to write here.
  await expect(main.getByRole('link', { name: 'New', exact: true })).toHaveCount(0);
  await expect(main.getByRole('checkbox')).toHaveCount(0);
  await expect(main.getByRole('link', { name: `Open in ${BUILT_IN_WORKSPACE}` })).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(nav.getByRole('link', { name: new RegExp(`^${AUTHOR.label}`) })).toHaveAttribute(
    'aria-description',
    FROM_HOME,
  );
  await captureScreen(page, 'shared-entries-04-blog-list', BOTH);

  // An entry URL of the type opened here points to its home instead of opening the editor.
  await page.goto(blogUrl(`content/${AUTHOR.key}/${adaId}`));
  await expect(page.getByText(`This entry is edited in ${BUILT_IN_WORKSPACE}`)).toBeVisible();
  await expect(page.getByRole('link', { name: `Open in ${BUILT_IN_WORKSPACE}` })).toHaveAttribute(
    'href',
    new RegExp(`/s/default/content/${AUTHOR.key}/${adaId}$`),
  );
  await expect(page.getByRole('button', { name: 'Publish', exact: true })).toHaveCount(0);
  await captureScreen(page, 'shared-entries-05-blog-entry', BOTH);
});

test('a post in the other workspace links a shared entry through the picker and publishes', async () => {
  await page.goto(blogUrl(`content/${POST.key}`));
  await page.getByRole('link', { name: 'New', exact: true }).first().click();
  await page.locator('[data-field-path="/title"]').getByRole('textbox').fill('Notes on engines');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/content/${POST.key}/[0-9a-f-]{36}`));
  articleId = new RegExp(`/content/${POST.key}/([0-9a-f-]{36})`).exec(page.url())?.[1] ?? '';

  const field = page.locator('[data-field-path="/author"]');
  await field.getByRole('button', { name: 'Choose Author' }).click();
  const picker = page.getByRole('dialog', { name: 'Choose Author' });
  await expect(picker.getByRole('option', { name: new RegExp(`${ADA}\\s*${FROM_HOME}`) })).toBeVisible();
  await expect(picker.getByRole('option', { name: new RegExp(GRACE) })).toBeVisible();
  await captureScreen(page, 'shared-entries-06-picker', DESKTOP);
  await picker.getByRole('option', { name: new RegExp(ADA) }).click();
  const linked = field.locator('[data-linked-entry]');
  await expect(linked).toContainText(ADA);
  await expect(linked).toContainText(`Author · from ${BUILT_IN_WORKSPACE}`);
  await expect(linked.getByRole('link', { name: `Open ${ADA} in ${BUILT_IN_WORKSPACE}` })).toBeVisible();

  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' &&
      response.url().includes(`/content/${POST.key}/${articleId}`) &&
      !response.request().postData()?.includes('"autosave":true'),
  );
  await page.keyboard.press('ControlOrMeta+s');
  expect((await saved).ok()).toBe(true);
  await entryDocument(page).publish();
  await captureScreen(page, 'shared-entries-07-linked', DESKTOP);
});

test('the home refuses to delete a linked shared entry and counts the links from other workspaces', async () => {
  const doc = entryDocument(page);
  await page.goto(mainUrl(`content/${AUTHOR.key}/${adaId}`));
  await expect(page.getByRole('heading', { level: 1, name: ADA })).toBeVisible();
  const drawer = await doc.openSettings();
  await drawer.getByRole('button', { name: 'Delete entry' }).click();
  const confirm = page.getByRole('alertdialog', { name: `Delete “${ADA}”?` });
  await expect(confirm).toContainText('1 published entry in another workspace links to this.');
  await captureScreen(page, 'shared-entries-08-delete-confirm', DESKTOP);
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  const alert = page.getByRole('alert').filter({ hasText: 'This entry is still linked' });
  await expect(alert).toContainText('1 published entry in another workspace links to it.');
  // The owner sees every workspace, so the count is broken down by workspace (names, never entries).
  await expect(alert).toContainText(`${BLOG.name}: 1 entry`);
  await captureScreen(page, 'shared-entries-09-delete-refused', DESKTOP);
  const still = await onMain().fetch('GET', `/content/${AUTHOR.key}/${adaId}`);
  expect(still.ok()).toBe(true);
});

test('the other workspace’s snapshot ledger names the home whose shared entries changed', async () => {
  // The fan-out takes the blog's number in a job, a moment after the home changed.
  await expect
    .poll(
      async () =>
        (await onBlog().get<{ items: { source: string }[] }>('/snapshots')).items.some(
          (snapshot) => snapshot.source === 'shared',
        ),
      { timeout: 20_000 },
    )
    .toBe(true);
  await page.goto(blogUrl('snapshots'));
  await expect(
    page.getByText(new RegExp(`^Shared entries from ${BUILT_IN_WORKSPACE} \\(snapshot \\d+\\) changed$`)).first(),
  ).toBeVisible();
  await captureScreen(page, 'shared-entries-10-blog-ledger', DESKTOP);
});
