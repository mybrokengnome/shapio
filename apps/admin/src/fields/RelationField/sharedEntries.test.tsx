// @vitest-environment jsdom
import '@/test/dom';
import type { AdminEntryPage, DefinitionListItem } from '@shapio/client';
import type { ModelDefinition, SchemaDefinition } from '@shapio/schema';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '@/api/queryKeys';
import type { FieldsEnvironment } from '@/fields/form/context';
import { FieldsProvider } from '@/fields/form/FieldsProvider';
import { createEntryFormStore } from '@/fields/form/store';
import { field, id, model } from '../../../../../packages/schema/src/testing/fixtures';
import { RelationField } from '.';

const mocks = vi.hoisted(() => ({ list: vi.fn(), targets: vi.fn() }));
vi.mock('@/api/client', () => ({
  adminApi: {
    models: { list: vi.fn() },
    components: { list: vi.fn() },
    interfaces: { list: vi.fn() },
    auth: { me: vi.fn() },
    content: { targets: mocks.targets, list: mocks.list },
  },
  apiClient: { request: vi.fn() },
  siteAdminApi: vi.fn(),
}));

const MAIN = { siteId: id(90), key: 'main', name: 'Main' };
const BLOG = { id: id(91), key: 'blog', name: 'Blog', isPrimary: false };
const author = model({ id: id(1), apiKey: 'author', label: 'Author' });
const AUTHOR_FIELD = id(40);
const post = model({
  id: id(2),
  apiKey: 'post',
  label: 'Post',
  fields: [
    field({ id: id(41), apiKey: 'title', label: 'Title', type: 'string' }),
    field({
      id: AUTHOR_FIELD,
      apiKey: 'author',
      label: 'Author',
      type: 'relation',
      settings: { target: author.id, cardinality: 'one' },
    }),
  ],
});
const models: ModelDefinition[] = [author, post];

const item = (definition: SchemaDefinition, home: typeof MAIN | null): DefinitionListItem =>
  ({ definition, pendingChange: null, home }) as unknown as DefinitionListItem;

/** Blog's view: authors live in Main; the admin works in `sites`. */
const seededClient = (sites: (typeof BLOG)[]) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.schema.definitions('model'), [item(author, MAIN), item(post, null)]);
  client.setQueryData(queryKeys.schema.definitions('interface'), []);
  client.setQueryData(queryKeys.me, {
    site: BLOG,
    sites,
    globalPermissions: [],
    modelPermissions: { [author.id]: ['read'], [post.id]: ['create', 'read', 'update'] },
  });
  return client;
};

const environment: FieldsEnvironment = {
  idPrefix: 'test-',
  model: post,
  models: new Map(models.map((definition) => [definition.id, definition])),
  components: new Map(),
  locale: null,
  entryId: null,
  readOnly: true,
  disabled: false,
  runtimeEditors: new Map(),
  pickMedia: () => Promise.resolve(null),
};

const page = (items: Array<{ id: string; name: string }>): AdminEntryPage =>
  ({
    items: items.map((entry) => ({
      id: entry.id,
      model: 'author',
      locale: 'en',
      version: 1,
      status: 'published',
      autosaved: false,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      data: { name: entry.name },
      author: null,
    })),
    pagination: { page: 1, pageSize: items.length, total: items.length, pageCount: 1 },
    locale: 'en',
    readOnly: { reason: 'sharedEntry', home: MAIN },
  }) as unknown as AdminEntryPage;

const renderField = (value: string, sites: (typeof BLOG)[]) =>
  render(
    <QueryClientProvider client={seededClient(sites)}>
      <FieldsProvider environment={environment} store={createEntryFormStore({ author: value })}>
        <RelationField
          value={value}
          onChange={() => undefined}
          onBlur={() => undefined}
          readOnly
          disabled={false}
          definition={post.fields[1]!}
          field={{ options: {} } as never}
          model={{} as never}
          context={{} as never}
          validation={{} as never}
          path="/author"
          inputId="author"
          labelId="author-label"
          describedBy={undefined}
        />
      </FieldsProvider>
    </QueryClientProvider>,
  );

beforeEach(() => {
  mocks.list.mockReset();
  mocks.targets.mockReset();
});

describe('a relation to a type whose shared entries live in another workspace', () => {
  it('marks the linked entry with its home and opens it there for an admin who works there', async () => {
    mocks.list.mockResolvedValue(page([{ id: id(10), name: 'Ada' }]));
    renderField(id(10), [BLOG, { id: MAIN.siteId, key: MAIN.key, name: MAIN.name, isPrimary: true }]);
    const row = await screen.findByText('Author · from Main');
    expect(row).toBeTruthy();
    const open = screen.getByRole('link', { name: /in Main$/ });
    expect(open.getAttribute('href')).toBe(`/s/main/content/author/${id(10)}`);
  });

  it('gives no link to an admin without a role in the home', async () => {
    mocks.list.mockResolvedValue(page([{ id: id(10), name: 'Ada' }]));
    renderField(id(10), [BLOG]);
    expect(await screen.findByText('Author · from Main')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('says the home has not published an entry the lookup did not return', async () => {
    mocks.list.mockResolvedValue(page([]));
    renderField(id(11), [BLOG]);
    expect(await screen.findByText(`Not published in Main · ${id(11).slice(0, 8)}`)).toBeTruthy();
    expect(screen.queryByText(/no longer exists/)).toBeNull();
  });
});
