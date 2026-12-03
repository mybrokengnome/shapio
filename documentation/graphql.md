# GraphQL

GraphQL is served at `{PUBLIC_URL}{BASE_PATH}/api/graphql`: POST with a JSON body
(`{ "query", "variables", "operationName" }`; `Content-Type: application/graphql` is not accepted, and neither are
batched requests), or GET for queries (`?query=…&variables=<JSON>`; a mutation over GET is refused with `405`).
Its schema is generated from your models, in memory: add a field in the admin and the next query can ask for it, with no restart. It
uses the same permissions, filters, page sizes and services as the [REST delivery API](delivery-api.md), so a
query returns exactly what the equivalent REST request returns.

## Playground

In the admin, **Develop → GraphQL** opens GraphiQL on the workspace you are working in: write a query, run it with
your admin session, and browse every type and field in its **Docs** panel, which shows each content type's and
field's label and help text. Your session can ask for drafts (`publicationState: DRAFT`); anonymous callers and
app users only ever get published content, and delivery tokens too unless their role grants Read drafts
([below](#reading-drafts)). GraphiQL follows the admin's light or dark look.

The **API explorer**'s GraphQL tab turns the request you built on its REST tab into the same query (filters,
sort, search, page, locale, snapshot and fields; `populate` has no GraphQL argument, since a query expands a
relation by selecting it) with **Open in playground**, which opens that query in Develop → GraphQL.

Outside the admin shell the page is at `/api/graphql/playground` (signed in to the admin): `?workspace=<key>`
points it at that workspace's schema, `?query=` opens it on an operation and `?theme=light|dark` fixes its theme. Its files
are served by Shapio itself, no CDN. Turn it off with `GRAPHQL_PLAYGROUND_ENABLED=false`.

## Authentication

The same credentials as REST, in the `Authorization: Bearer` header: a delivery token, an admin API token, or
an app user's access token. Without one the request is anonymous and gets what the public app role grants.
Requests made with the admin's session cookie must also send the `X-CSRF-Token` header.

On an instance with several [workspaces](workspaces.md), a request reads one workspace, chosen as in REST
([Delivery API](delivery-api.md#workspaces)): the token's workspace, else the `Shapio-Workspace` header or
`?workspace=`, else the primary workspace. Server 0.8.2 or later; `Shapio-Site` and `?site=` work on every
version. Naming another workspace than the token's is refused with `403 SITE_MISMATCH`. The entries,
`_snapshot` and `_changes` are the request workspace's. GET responses vary on `Shapio-Workspace`,
`Shapio-Site`, and `Shapio-Schema-Version` as well as on the credentials.

Each workspace has its own schema: its own content types and the shared ones. Within a workspace, the schema
follows the caller's role ([below](#what-each-caller-sees)). Two workspaces can each have a `post` with different
fields, and each workspace's schema shows its own; a content type of one workspace is not in another workspace's
schema or introspection, so a query for it there fails validation (`400`). Generate client types per workspace
(introspect with `?workspace=` or `Shapio-Workspace`). A workspace's schema is built on its first request and
rebuilt when a model changes; a workspace's schema that no request has used for ten minutes is dropped from
memory and built again when next asked for.

A content type with a [home workspace](workspaces.md#shared-entries) is in every workspace's schema. Outside its
home, its queries and relation fields return the home's published entries, under the caller's own rights, and
it has no mutations: its entries are written only in the home.

```graphql
query {
  posts {
    nodes {
      title
      author {
        name
      }
    }
  }
}
```

## What each caller sees

Admin sessions and admin API tokens see the whole schema of the workspace. A delivery token, an app user or an
anonymous caller sees only what its role allows:

- content types it may neither read nor write are left out, names included; one it may only write (a contact
  form, say) has its mutations and no queries;
- fields with `public: false` are left out, in components too, unless the role names them; filter, sort and
  input types hold the same fields (inputs: those the role may write);
- a relation to a content type the caller can't read is left out (REST keeps the key, always `null` or `[]`).

So a query naming a hidden field or content type fails validation (`400`, `Cannot query field "…" on type "…"`),
exactly like a name that doesn't exist. A caller allowed no content type at all gets what REST answers instead:
`401 UNAUTHENTICATED` when anonymous (send a token or sign in), `403 FORBIDDEN` otherwise. Introspect with the token your client will use, and generate its types
from that. Callers whose roles allow the same fields share one schema; each is built on its first request and
again after a model changes.

## Schema shape

For a collection `article` (plural API ID `articles`) Shapio generates:

| Name                                                                                           | What                                                |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `article(id: ID!, locale, fallback, snapshot, publicationState)`                               | one entry, or null                                  |
| `articles(filter, sort, search, page, pageSize, locale, fallback, snapshot, publicationState)` | `{ nodes, totalCount, pageInfo, locale, snapshot }` |
| `Article`, `ArticleFilter`, `ArticleSort`, `ArticleInput`, `ArticleConnection`                 | the types behind them                               |
| `createArticle`, `updateArticle`, `deleteArticle`, `publishArticle`, `unpublishArticle`        | mutations, for principals allowed to write          |

The list query takes the collection's plural API ID; everything else is named after the singular API ID
([Modeling](modeling.md#kinds-of-definitions)).

`updateArticle` takes the `expectedVersion` you read; `publishArticle` takes it optionally, for a publish of one
locale, and refuses with `CONTENT_VERSION_CONFLICT` when the draft has moved since, as REST does.

Mutations return the entry's state, never its values (writes create drafts): `EntryState { id locale version
status createdAt updatedAt publishedAt }`. Until 0.5.17 this type was called `Entry`; that name now belongs to
the interface every entry type implements ([Interfaces](#interfaces)). Selecting fields keeps working, but a
fragment on the mutation result (`fragment state on Entry { version status }`) must now name `EntryState`.

A single type `home` is `home(locale, …)`. Field types: rich text is `RichText { json html }` (`html` is rendered only when selected), media is
`Media { id url width height alt variants { name width url } … }`, a relation is the target type (or a list of
it), a component is its own type, and a dynamic zone is a list of a union of its components (ask for
`__typename`). Every entry also has `localizations` (its versions in the other locales).
A code field is a `String`, exactly as saved; its description ends with its language (`Code: html`), so
introspection tells a site how to treat it.

Every component type has `id: ID!`, the item's stable ID, on a single component, on each item of a repeatable
component, and on each item of a dynamic zone (server 0.9.0 or later). Component input types take an optional
`id`: send back the `id` of each item you read, so it is paired with the stored item it continues and keeps the
fields you cannot see ([Writing components](delivery-api.md#writing-components)). Mutations return
`EntryState`, which carries no item IDs; the REST write response's `itemIds` has no GraphQL counterpart.

**Caching clients.** Apollo Client, Relay, and urql's Graphcache store objects by `__typename` and `id`. An item
keeps its `id` when it is edited, and an unchanged item has the same `id` in the draft and the published
version, so a client that reads both (drafts mode and published reads, or a snapshot and today) would merge two
versions of an item into one cache record. (A shared field's items have the same `id`, and the same content, in
every locale; a localized field's items have their own `id` in each locale.) Keep component types out of the
normalized cache: in Apollo Client, set `keyFields: false` for each component type in `typePolicies`
(`{ Hero: { keyFields: false } }`); in urql's Graphcache, `keys: { Hero: () => null }`; in Relay, give the
environment a `getDataID` that returns no ID for component types. Entries share their `id` between the draft and
the published version too.

### Types that extend a type

A type with kinds ([Modeling](modeling.md#types-that-extend-a-type)) gets an **interface** named after it:
Post, with Guide and Opinion as kinds, gets `PostInterface`. It holds the system fields and every field the
whole family shares (the post's fields), as your role may read them. `Post`, `Guide`, and `Opinion` all
implement it, and a kind of a kind implements every ancestor's interface.

| Name                                   | Returns                                              |
| -------------------------------------- | ---------------------------------------------------- |
| `posts(filter, sort, search, page, …)` | every post, of any kind: `nodes` are `PostInterface` |
| `post(id: ID!, …)`                     | one post of any kind, as `PostInterface`             |
| `guides(…)`, `guide(id)`               | guides only, as `Guide`                              |
| a relation to Post, in any type        | `PostInterface` (or a list of it)                    |

Filters and sorts on `posts` take the shared fields. GraphQL names don't nest: a kind's names come from its own
API IDs (`guide`, `guides`, `Guide`), even though its REST route is `posts/guides`.

Ask for a kind's own fields with an inline fragment, and for the kind itself with `__typename`:

```graphql
query Posts {
  posts(sort: [{ publishedOn: DESC }], pageSize: 10) {
    nodes {
      __typename
      id
      title
      ... on Guide {
        timeToComplete
      }
      ... on Opinion {
        stance
      }
    }
  }
}
```

A kind your role can't read is not in your schema, and its entries are left out of `posts`. A type without
kinds keeps exactly the schema it had. When it gains its first kind, `posts` and relations to Post start
returning `PostInterface`: queries that ask for the post's fields keep working, but regenerate your client
types. `PostInterface` is only generated once Post has a kind; a type whose own names would collide with it is
refused when you save it.

### Interfaces

A Shapio [interface](modeling.md#interfaces) is a GraphQL interface named after its API ID: Featurable is
`Featurable`. It holds the system fields and the contract fields, and every member's type implements it (a kind
of a member too, through its parent).

| Name                                                                                              | Returns                                                       |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `featurables(filter, sort, search, page, pageSize, locale, fallback, snapshot, publicationState)` | `FeaturableConnection`: every member's entries, as Featurable |
| `featurable(id: ID!, …)`                                                                          | one entry of any member, as `Featurable`, or null             |
| `FeaturableFilter`, `FeaturableSort`, `FeaturableConnection`                                      | the types behind them, over the contract fields               |
| a relation to Featurable, in any type                                                             | `Featurable` (or a list of it)                                |
| a relation to any entry                                                                           | `Entry` (or a list of it)                                     |

An interface has no mutations: write through its members' types. Ask for a member's own fields with inline
fragments, and for its type with `__typename`:

```graphql
query Featured {
  featurables(sort: [{ title: ASC }], pageSize: 10) {
    nodes {
      __typename
      id
      title
      ... on BlogPost {
        readingTime
      }
      ... on RoadmapItem {
        status
      }
    }
  }
}
```

**`Entry`.** Every schema has an interface `Entry` with the system fields (`id`, `locale`, `createdAt`,
`updatedAt`, `publishedAt`, and the rest every entry type has), and every entry type and every generated
interface implements it. A relation whose target is Any entry returns `Entry`; read its fields with fragments
on the types you expect. `Entry` has no `localizations`.

**What your role sees.** An interface is in your schema when you may read at least one of its members; its
entries come only from the members you may read. Its fields are the contract fields you may read on every member
you may read, so the interface is always valid for the types in your schema. A contract `enum` field is left
out of the GraphQL interface and its filter and sort inputs, because each type names its own enum type; read it
with a fragment on the member (REST lists, filters, and sorts on it as usual).

**Names.** An interface claims its type name, its `Filter`, `Sort`, `Connection`, and `Edge` types, and its two
queries, in the same namespace as types: a type and an interface can't share a name, and an interface called
`Entry` is refused.

### Reading drafts

`publicationState: DRAFT` reads drafts. Admin users and admin API tokens may ask for it, and so may a delivery
token whose role grants **Read drafts** ([drafts mode](delivery-api.md#drafts-in-development), for a site's
development server). Anyone else gets `DRAFTS_FORBIDDEN`. An operation that reads drafts is answered with
`Cache-Control: private, no-store`, and its connections report `snapshot: null` (drafts cannot be pinned).

SEO fields come back as stored. `_site { key name seo { … } }` returns the request's workspace (`key` and
`name` are the workspace's) and the website's SEO defaults (`seo`); merge them with `resolveSeo()` from `@shapio/client` ([SEO fields](seo.md#graphql)).

## Example

```graphql
query Articles($locale: String) {
  articles(
    locale: $locale
    filter: { publishedOn: { gte: "2026-09-01" } }
    sort: [{ publishedOn: DESC }]
    pageSize: 10
  ) {
    totalCount
    snapshot
    nodes {
      id
      title
      slug
      body {
        html
      }
      cover {
        url
        alt
        width
        height
      }
      author {
        name
      }
    }
  }
}
```

```sh
curl "$SHAPIO_URL/api/graphql" \
  -H "Authorization: Bearer $SHAPIO_DELIVERY_TOKEN" -H 'Content-Type: application/json' \
  -d '{"query":"query($locale: String) { articles(locale: $locale, sort: [{ publishedOn: DESC }]) { totalCount nodes { title author { name } } } }","variables":{"locale":"fr"}}'
```

Filters mirror REST's operators without the `$`: `{ publishedOn: { gte: "2026-09-01" } }`,
`{ slug: { containsi: "snapshot" } }` (text matching and ranges need a filterable field, as in REST),
`{ or: [{ slug: { eq: "a" } }, { slug: { eq: "b" } }] }`. Pin a build to one moment with `snapshot`, exactly as
with REST.

## Snapshots

Two root queries mirror REST's `/api/snapshots` endpoints, for incremental builds:

| Query                                    | What                                                                                                                |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `_snapshot`                              | `{ snapshot schemaVersion publishedAt }`: the current snapshot, to pin the build to                                 |
| `_changes(from: Int!, to, after, first)` | `{ from to fromSchemaVersion toSchemaVersion nextCursor nodes { id modelKey routeKey locales { locale change } } }` |

```graphql
query Since($from: Int!) {
  _snapshot {
    snapshot
  }
  _changes(from: $from, first: 100) {
    toSchemaVersion
    fromSchemaVersion
    nextCursor
    nodes {
      modelKey
      id
      locales {
        locale
        change
      }
    }
  }
}
```

`change` is `PUBLISHED`, `UPDATED`, or `UNPUBLISHED`; only models the caller may read are reported. A kind's
`routeKey` is nested (`posts/guides`). When the two
schema versions differ, rebuild the affected models. In a workspace that reads
[shared entries](workspaces.md#snapshots-and-shared-entries), `_changes` also lists those that changed in their
home, and `_snapshot` moves when they do. See [Snapshots and the changes API](snapshots.md).

These names are reserved: `_changes`, `_snapshot` and `_schemaVersion` as query names, and `SnapshotChange`,
`SnapshotChangeKind`, `SnapshotChangeLocale`, `SnapshotChangePage`, `SnapshotInfo`, `Entry`, `EntryState`,
and `Node` as type names. A model or interface whose generated names would collide with them is refused when
you save it.

## Older schema versions

A request that names a schema version, with the `Shapio-Schema-Version` header (or `?schemaVersion=` on GET),
is answered by **that version's schema**: its type names, fields, and arguments, with today's content read into
it as REST does ([Schema lenses](schema-lenses.md)). Server 0.9.0 or later. A client whose queries were
written and validated against version 17 keeps validating after a field is renamed or a type changes:

```sh
curl "$SHAPIO_URL/api/graphql" \
  -H "Authorization: Bearer $SHAPIO_DELIVERY_TOKEN" -H 'Content-Type: application/json' \
  -H "Shapio-Schema-Version: $SCHEMA_VERSION" \
  -d '{"query":"{ articles(pageSize: 5) { nodes { title teaser } } }"}'
```

- What your role may see is always today's, as for any query: a field private now, or outside your grant now,
  is not in that version's schema, and a query naming it fails validation as it would today. A field removed
  since reads `null` (`[]` for lists) when it was public in that version and your grant covers every public
  field of the content type today; a grant that names fields does not see removed ones.
- A content type deleted since is not in the schema for delivery tokens, app users, and anonymous callers: a
  query naming it fails validation (REST answers `404`). Admin callers see it, reading as empty (no nodes, a
  single read `null`). One that switched between a collection and a single type is refused (`LENS_UNCOVERED`).
- A version not used recently costs a schema build; past a small budget of such builds per caller and minute
  the request is answered `429 LENS_BUDGET_EXCEEDED`.
- Filters and sorts follow REST: one on a field whose stored form changed since the version, or that is gone,
  is refused (`LENS_QUERY_UNSUPPORTED`).
- Introspection with the header shows that version's schema, so a client generated from it keeps validating,
  mutations included.
- The response carries `extensions.schemaVersion: { requested, current }` (both as `<schemaId>:<version>`), and `_schemaVersion`
  answers the version the request named (the number), today's when it names none.
- **Mutations** that name a schema version take that version's names and input types, under today's
  permissions, and write as [REST writes through an older version](schema-lenses.md#writes) do: fields unchanged
  or only renamed are written, values the client does not know are kept, and validation errors name the
  client's fields. Any other field is refused with `extensions.code: LENS_WRITE_UNSUPPORTED` and every refused
  field in `extensions.issues` (a JSON pointer in the client's names and how it changed), unless its value is
  what a read returns, which keeps the stored value. A content type deleted since has no mutations (a document
  naming one fails validation); one that switched between a collection and a single type is refused
  (`LENS_UNCOVERED`).

## Limits

- Query depth: `GRAPHQL_MAX_DEPTH` (10).
- Document size: at most `GRAPHQL_MAX_TOKENS` (5,000) tokens; a longer document answers `400 QUERY_TOO_LARGE`
  before it is parsed. Full introspection is 184 tokens and the API explorer's largest generated queries about
  2,500, so ordinary clients are far under it. A document nested too deeply to parse answers
  `400 QUERY_TOO_DEEP`.
- Content depth: variables and inline values accept content as deep as a REST body does (stored content may be
  at most 100 levels deep); deeper ones answer `422 BODY_TOO_DEEP`.
- GraphQL validates a document before it looks up entries or versions, so a validation error answers before a
  `404` or a `409`.
- Estimated cost: `GRAPHQL_MAX_COMPLEXITY` (20 000). Each field costs 1, multiplied by the page sizes and lists
  around it; a collection query also costs its page size (the rows it reads) and `totalCount` costs 10 (a
  count query). Ask for smaller pages or fewer nested lists if you hit it (`QUERY_TOO_COMPLEX`).
- At most 30 aliased fields in one selection (`QUERY_TOO_MANY_ALIASES`), so one request cannot repeat an
  expensive field thousands of times.
- `pageSize` is at most 100, like REST.
- Introspection is open to admins and API tokens. Anonymous callers and app users get it only with
  `GRAPHQL_PUBLIC_INTROSPECTION=true`.
- `GRAPHQL_ENABLED=false` turns GraphQL off.
