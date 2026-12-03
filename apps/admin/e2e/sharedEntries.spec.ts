import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { BUILT_IN_WORKSPACE } from './support/accounts';
import { captureScreen } from './support/capture';
import { ADMIN_URL, SCREENSHOT_DIR } from './support/constants';
import { entryDocument } from './support/entryDocument';
import { renderScheme } from './support/schemes';
import { ADMIN_API, signInAsOwner } from './support/session';
import { siteApi } from './support/sites';

/**
 * Shared entries (plan shared-content, D10) against the real API: a shared content type gets a home workspace
 * in the builder; another workspace lists the home's published entries read-only with a link to edit them
 * there, and links its own post to one through the relation picker; the home then can't delete the linked
 * entry and says how many entries of other workspaces link to it. An empty type's home moves, and an admin
 * who can't publish it in the old home is refused; a link to an entry the home stopped publishing is refused
 * inline; a save that lost a lock wait offers to try again; snapshot rows of shared entries open in their
 * home, or name them only for an admin without a role there. Captured in light and dark with axe.
 * Everything it creates is removed at the end, so the specs after it see one workspace again.
 */
test.describe.configure({ mode: 'serial' });

const BLOG = { key: 'blog', name: 'Blog' };
const AUTHOR = { key: 'sharedAuthor', plural: 'sharedAuthors', label: 'Author' };
const POST = { key: 'blogArticle', plural: 'blogArticles', label: 'Article' };
/** Shared and empty: its home can move, since no workspace holds entries of it. */
const TOPIC = { key: 'sharedTopic', plural: 'sharedTopics', label: 'Topic' };
/** May change shared schema everywhere, but publishes topics in the built-in workspace only. */
const MOVER = { name: 'Mo Mover', email: 'mover@example.com', password: 'moving-day-2026' };
/** Works in the blog only: shared entries of the built-in workspace are named, never linked. */
const VIEWER = { name: 'Val Viewer', email: 'viewer@example.com', password: 'reading-day-2026' };
const ADA = 'Mary Shelley';
const GRACE = 'Grace Hopper';
/** A draft in the home: never offered to another workspace, which may only link published shared entries. */
const DRAFT = 'Octavia Butler';
const BOTH = { viewports: ['desktop', 'phone'] } as const;
const DESKTOP = { viewports: ['desktop'] } as const;
const FROM_HOME = `From ${BUILT_IN_WORKSPACE}`;

let page: Page;
let authorId = '';
let postModelId = '';
let blogId = '';
let adaId = '';
let graceId = '';
let draftId = '';
let articleId = '';
let secondArticleId = '';
let topicId = '';
let mainId = '';
const roleIds: string[] = [];
/** The blog's number taken when the home unpublished an author (the republish takes a newer one). */
let unpublishedSeq = 0;
const pageErrors: string[] = [];

const onMain = () => siteApi(page.request);
const onBlog = () => siteApi(page.request, BLOG.key);
const blogUrl = (path: string) => `${ADMIN_URL}s/${BLOG.key}/${path}`;
const mainUrl = (path: string) => `${ADMIN_URL}s/default/${path}`;

const global = (action: string, modelId: string | null = null) => ({
  action,
  modelId,
  condition: null,
  fieldIds: null,
});

const createRole = async (key: string, permissions: ReturnType<typeof global>[]) => {
  const { id } = await onMain().send<{ id: string }>('POST', '/roles', {
    key,
    name: key,
    kind: 'admin',
    permissions,
  });
  roleIds.push(id);
  return id;
};

/** Invites an admin with these role assignments and signs them in through the invitation, in a new context. */
const signInAdmin = async (
  browser: Browser,
  account: typeof MOVER,
  assignments: Array<{ roleId: string; siteId: string | null }>,
) => {
  const invitation = await onMain().send<{ id: string }>('POST', '/invitations', {
    email: account.email,
    assignments,
  });
  const { acceptUrl } = await onMain().send<{ acceptUrl: string }>(
    'POST',
    `/invitations/${invitation.id}/link`,
  );
  const token = decodeURIComponent(acceptUrl.split('#token=')[1] ?? '');
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const invitee = await context.newPage();
  invitee.on('pageerror', (error) => pageErrors.push(error.message));
  const { csrfToken } = (await (await invitee.request.get(`${ADMIN_API}/auth/csrf`)).json()) as {
    csrfToken: string;
  };
  const accepted = await invitee.request.post(`${ADMIN_API}/invitations/accept`, {
    headers: { 'x-csrf-token': csrfToken },
    data: { token, name: account.name, password: account.password },
  });
  expect(accepted.ok(), await accepted.text()).toBe(true);
  return invitee;
};

const openModelSettings = async (target: Page) => {
  const settings = target.getByRole('button', { name: 'Model settings' });
  if ((await settings.getAttribute('aria-expanded')) !== 'true') {
    await settings.click();
  }
  return target
    .locator('section:not([data-slot])')
    .filter({ has: target.getByRole('heading', { name: 'Shared entries', exact: true }) });
};

/** The newest `shared` number of the blog's ledger after `after`, once the fan-out took it. */
const nextSharedSnapshot = async (after: number) => {
  let seq = 0;
  await expect
    .poll(
      async () => {
        const { items } = await onBlog().get<{ items: { seq: number; source: string }[] }>('/snapshots');
        seq = items.find((snapshot) => snapshot.source === 'shared' && snapshot.seq > after)?.seq ?? 0;
        return seq;
      },
      { timeout: 20_000 },
    )
    .toBeGreaterThan(0);
  return seq;
};

/**
 * Light and dark screenshots with a toast that stays until it is acted on (`captureScreen` waits for toasts
 * to clear before its axe run, which leaves toasts out anyway).
 */
const captureWithToast = async (target: Page, name: string) => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await target.mouse.move(0, 0);
  for (const scheme of ['light', 'dark'] as const) {
    const restore = await renderScheme(target, scheme);
    // The look switch transitions colors: shoot once nothing is mid-animation.
    await target.waitForTimeout(100);
    await target.waitForFunction(() =>
      document.getAnimations().every((animation) => animation.playState !== 'running'),
    );
    await target.screenshot({ path: join(SCREENSHOT_DIR, `${name}-desktop-${scheme}.png`) });
    await restore();
  }
};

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
  {
    const draft = await onMain().send<{ id: string }>('POST', `/content/${AUTHOR.key}`, {
      data: { name: DRAFT },
    });
    draftId = draft.id;
  }
  mainId =
    (await onMain().get<Array<{ id: string; key: string }>>('/sites')).find((site) => site.key === 'default')
      ?.id ?? '';
  const topicName = randomUUID();
  topicId = (
    await onMain().send<{ definitionId: string }>('POST', '/models', {
      scope: 'network',
      definition: {
        kind: 'collection',
        apiKey: TOPIC.key,
        pluralApiKey: TOPIC.plural,
        label: TOPIC.label,
        display: { titleFieldId: topicName },
        fields: [{ id: topicName, apiKey: 'name', label: 'Name', type: 'string', required: true }],
      },
    })
  ).definitionId;
  const topic = await onMain().get<{ version: number }>(`/models/${topicId}`);
  await onMain().send('PUT', `/models/${topicId}/home`, { siteId: mainId, version: topic.version });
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

const clearHomeAndDelete = async (modelId: string) => {
  const found = await onMain().fetch('GET', `/models/${modelId}`);
  if (found.ok()) {
    const { version, home } = (await found.json()) as { version: number; home: unknown };
    if (home) {
      await onMain().send('PUT', `/models/${modelId}/home`, { siteId: null, version });
    }
  }
};

test.afterAll(async () => {
  const users = await onMain().get<Array<{ id: string; email: string }>>('/users');
  for (const user of users.filter(({ email }) => email === MOVER.email || email === VIEWER.email)) {
    await onMain().send('DELETE', `/users/${user.id}`);
  }
  for (const roleId of roleIds) {
    await onMain().send('DELETE', `/roles/${roleId}`);
  }
  for (const id of [articleId, secondArticleId].filter(Boolean)) {
    await onBlog().send('DELETE', `/content/${POST.key}/${id}`);
  }
  if (topicId) {
    await clearHomeAndDelete(topicId);
    await deleteDefinition(onMain(), `/models/${topicId}`);
  }
  if (postModelId) {
    await deleteDefinition(onBlog(), `/models/${postModelId}`);
  }
  if (authorId) {
    await clearHomeAndDelete(authorId);
    for (const entryId of [adaId, graceId, draftId].filter(Boolean)) {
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
  await expect(picker.getByRole('option', { name: new RegExp(DRAFT) })).toHaveCount(0);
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
    page
      .getByText(new RegExp(`^Shared entries from ${BUILT_IN_WORKSPACE} \\(snapshot \\d+\\) changed$`))
      .first(),
  ).toBeVisible();
  await captureScreen(page, 'shared-entries-10-blog-ledger', DESKTOP);
});

test('an empty shared type moves its home, with a confirmation that names both workspaces', async () => {
  await page.goto(mainUrl(`content/${TOPIC.key}?tab=structure`));
  const section = await openModelSettings(page);
  const entries = section.getByRole('combobox', { name: 'Entries' });
  await expect(entries).toHaveText(`Shared from ${BUILT_IN_WORKSPACE}`);
  await entries.click();
  await page.getByRole('option', { name: `Shared from ${BLOG.name}` }).click();
  await section.getByRole('button', { name: 'Apply' }).click();
  const confirm = page.getByRole('alertdialog', {
    name: `Move the home of ${TOPIC.label} from ${BUILT_IN_WORKSPACE} to ${BLOG.name}?`,
  });
  await expect(confirm).toContainText(
    `You need permission to read and publish it in both ${BUILT_IN_WORKSPACE} and ${BLOG.name}.`,
  );
  await captureScreen(page, 'shared-entries-11-move-confirm', DESKTOP);
  await confirm.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Home workspace saved.').first()).toBeVisible();
  await expect(entries).toHaveText(`Shared from ${BLOG.name}`);
  expect((await onMain().get<{ home: { key: string } | null }>(`/models/${topicId}`)).home?.key).toBe(
    BLOG.key,
  );
});

test('moving a home is refused, in the confirmation, to an admin who cannot publish the type in the old home', async ({
  browser,
}) => {
  // Shared schema everywhere, but topics are published in the built-in workspace only, not in the blog
  // (the home since the move): moving them back needs read and publish in both.
  const schema = await createRole('e2e-shared-schema', [
    global('read'),
    global('schema.create'),
    global('schemaManage'),
  ]);
  const publishHere = await createRole('e2e-publish-topics-here', [global('publish', topicId)]);
  const mover = await signInAdmin(browser, MOVER, [
    { roleId: schema, siteId: null },
    { roleId: publishHere, siteId: mainId },
  ]);
  await mover.goto(mainUrl(`content/${TOPIC.key}?tab=structure`));
  const section = await openModelSettings(mover);
  const entries = section.getByRole('combobox', { name: 'Entries' });
  await expect(entries).toHaveText(`Shared from ${BLOG.name}`);
  await entries.click();
  await mover.getByRole('option', { name: `Shared from ${BUILT_IN_WORKSPACE}` }).click();
  await section.getByRole('button', { name: 'Apply' }).click();
  const confirm = mover.getByRole('alertdialog', {
    name: `Move the home of ${TOPIC.label} from ${BLOG.name} to ${BUILT_IN_WORKSPACE}?`,
  });
  await confirm.getByRole('button', { name: 'Apply' }).click();
  // The server's reason, in the confirmation; nothing moved.
  await expect(confirm.getByRole('alert')).toContainText('You need permission to read and publish');
  await captureScreen(mover, 'shared-entries-12-move-forbidden', DESKTOP);
  expect((await onMain().get<{ home: { key: string } | null }>(`/models/${topicId}`)).home?.key).toBe(
    BLOG.key,
  );
  await mover.context().close();
});

test('a link to a shared entry its home stopped publishing is refused inline when saved', async () => {
  await page.goto(blogUrl(`content/${POST.key}`));
  await page.getByRole('link', { name: 'New', exact: true }).first().click();
  await page.locator('[data-field-path="/title"]').getByRole('textbox').fill('Notes on compilers');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/content/${POST.key}/[0-9a-f-]{36}`));
  secondArticleId = new RegExp(`/content/${POST.key}/([0-9a-f-]{36})`).exec(page.url())?.[1] ?? '';

  const field = page.locator('[data-field-path="/author"]');
  await field.getByRole('button', { name: 'Choose Author' }).click();
  const picker = page.getByRole('dialog', { name: 'Choose Author' });
  const grace = picker.getByRole('option', { name: new RegExp(GRACE) });
  await expect(grace).toBeVisible();
  // The home unpublishes her while the picker is open: the list on screen still offers her.
  const before = await nextSharedSnapshot(0);
  await onMain().send('POST', `/content/${AUTHOR.key}/${graceId}/unpublish`, {});
  unpublishedSeq = await nextSharedSnapshot(before);
  await grace.click();
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' &&
      response.url().includes(`/content/${POST.key}/${secondArticleId}`) &&
      !response.request().postData()?.includes('"autosave":true'),
  );
  await page.keyboard.press('ControlOrMeta+s');
  expect((await saved).status()).toBe(422);
  await expect(field).toContainText(
    `${BUILT_IN_WORKSPACE} hasn't published this entry, so it can't be linked yet. Pick a published one, or publish it there first.`,
  );
});

test('a save that lost a lock wait to another write offers to try again, and the retry saves', async () => {
  // Published again in the home, so the link is valid; the first save is answered as if it lost a lock wait.
  await onMain().send('POST', `/content/${AUTHOR.key}/${graceId}/publish`, {});
  const entryPath = `/content/${POST.key}/${secondArticleId}`;
  let refused = false;
  await page.route(
    (url) => url.pathname.endsWith(entryPath),
    async (route) => {
      const request = route.request();
      if (!refused && request.method() === 'PUT' && !request.postData()?.includes('"autosave":true')) {
        refused = true;
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'LOCK_CONFLICT', message: 'Someone else was saving at the same time. Try again.' },
          }),
        });
        return;
      }
      await route.continue();
    },
  );
  // Earlier toasts gone first, so the retry is the one toast on screen.
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 15_000 });
  await page.keyboard.press('ControlOrMeta+s');
  const toast = page
    .locator('[data-sonner-toast]')
    .filter({ hasText: 'Someone else was saving at the same moment. Nothing was saved, so try again.' });
  await expect(toast).toBeVisible();
  await captureWithToast(page, 'shared-entries-13-retry-toast');
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' &&
      response.url().includes(entryPath) &&
      !response.request().postData()?.includes('"autosave":true'),
  );
  await toast.getByRole('button', { name: 'Try again' }).click();
  expect((await saved).ok()).toBe(true);
  expect(refused).toBe(true);
  const field = page.locator('[data-field-path="/author"]');
  await expect(field).not.toContainText("hasn't published this entry");
  await expect(field.locator('[data-linked-entry]')).toContainText(GRACE);
  await page.unroute((url) => url.pathname.endsWith(entryPath));
});

test('snapshot rows of shared entries open in their home, and are only named for an admin without a role there', async ({
  browser,
}) => {
  // Publishing her again changed the home's shared entries: the blog took a number that reads them.
  const latest = await nextSharedSnapshot(unpublishedSeq);
  const homeEntry = new RegExp(`/s/default/content/${AUTHOR.key}/${graceId}`);

  await page.goto(blogUrl(`snapshots/${latest}`));
  const row = page.getByRole('row').filter({ hasText: graceId });
  await expect(row.getByRole('link', { name: graceId })).toHaveAttribute('href', homeEntry);
  await captureScreen(page, 'shared-entries-14-changes-open-in-home', DESKTOP);

  await page.goto(blogUrl(`snapshots/${latest}?tab=timeline`));
  const card = page.getByRole('listitem', { name: new RegExp(GRACE) });
  await expect(card.getByRole('link', { name: `Open in ${BUILT_IN_WORKSPACE}` })).toHaveAttribute(
    'href',
    homeEntry,
  );
  await expect(card.getByRole('button', { name: /Open this version/ })).toHaveCount(0);
  await captureScreen(page, 'shared-entries-15-timeline-open-in-home', DESKTOP);

  // Someone who works in the blog only: the row names the entry, and nothing links to a workspace they can't open.
  const viewerRole = await createRole('e2e-blog-viewer', [global('read'), global('changes.manage')]);
  const viewer = await signInAdmin(browser, VIEWER, [{ roleId: viewerRole, siteId: blogId }]);
  await viewer.goto(blogUrl(`snapshots/${latest}`));
  const plain = viewer.getByRole('row').filter({ hasText: graceId });
  await expect(plain).toBeVisible();
  await expect(plain.getByRole('link')).toHaveCount(0);
  await viewer.goto(blogUrl(`snapshots/${latest}?tab=timeline`));
  const viewerCard = viewer.getByRole('listitem', { name: new RegExp(GRACE) });
  await expect(viewerCard).toBeVisible();
  await expect(viewerCard.getByRole('link')).toHaveCount(0);
  await expect(viewerCard.getByRole('button', { name: /Open this version/ })).toHaveCount(0);
  await viewer.context().close();
});
