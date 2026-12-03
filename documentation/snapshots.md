# Snapshots and the changes API

Every publish moves its workspace's **publication snapshot** number forward. Each workspace has its own sequence
(snapshot 12 of one workspace says nothing about another), and the snapshot routes, `?snapshot=N` and GraphQL's
`_snapshot` and `_changes` answer for the request's workspace ([Delivery API](delivery-api.md#workspaces)). Delivery responses report the snapshot
they read in `meta.snapshot`, and `?snapshot=N` reads published content as it was at snapshot N
([Delivery API](delivery-api.md#snapshots-one-consistent-moment)). This page covers the parts built for site
builds: pinning a build to a snapshot, asking what changed between two snapshots, and refreshing only the
pages that changed.

## Pinning a build

Read the current snapshot once, when the build starts, and pass it with every request:

```sh
curl -H "Authorization: Bearer $SHAPIO_DELIVERY_TOKEN" "$SHAPIO_URL/api/snapshots/current"
# {"snapshot":42,"schemaVersion":17,"publishedAt":"2026-10-02T09:30:00.000Z",
#  "schemaVersionToken":"0d5c8f2a-6b1e-4c3d-9f70-2e8a4b6c1d95:17"}

curl -H "Authorization: Bearer $SHAPIO_DELIVERY_TOKEN" "$SHAPIO_URL/api/content/articles?snapshot=42&fields=title,slug"
```

A publish in the middle of the build then cannot produce a site that mixes two moments. Deployment triggers
carry the snapshot to build, and the [example site](example-site.md) pins every build this way.

A pin covers [shared entries](workspaces.md#snapshots-and-shared-entries) too: each snapshot of a workspace
records which snapshot of each home workspace it reads, so `?snapshot=42` serves the same authors forever. A
home's change reaches the reading workspace's current number a moment after it is live (typically within a
second), when that workspace takes its new number.

`schemaVersion` is the schema delivery serves now; `schemaVersionToken` (server 0.9.0 or later) is the same
version as a client names it ([Schema lenses](schema-lenses.md)). Old snapshots are read through the **current** schema,
unless the request names a schema version: fields added since then are empty, removed fields are gone, and a
value stored under an earlier field type (text that has since become rich text, say) is returned as `null`
(`[]` for list fields), never passed off as the new type.

### Pinning the shape too

A build can pin the shape of the content as well as the moment. Name the schema version the site was built
against (the `SCHEMA_VERSION` that `shapio types generate` writes) next to the snapshot: **the snapshot picks
the content, the schema version picks the shape**.

```sh
curl -H "Authorization: Bearer $SHAPIO_DELIVERY_TOKEN" \
  "$SHAPIO_URL/api/content/articles?snapshot=42&schemaVersion=$SCHEMA_VERSION&fields=title,slug"
```

Renamed fields and routes then read under the names the site knows, and a model change made in the middle of
the build cannot change the shape any page sees. Visibility and permissions are still today's, so this is not
a replay of what the instance served at snapshot 42. A snapshot read that names no schema version reads exactly
as described above. Details in [Schema lenses](schema-lenses.md#with-snapshots).

The diff below honors a schema version too: with one named, entries are reported under the route keys and API
IDs of that version, and content types it does not know are left out.

## What changed between two snapshots

```sh
curl -H "Authorization: Bearer $SHAPIO_DELIVERY_TOKEN" \
  "$SHAPIO_URL/api/snapshots/changes?from=38&to=42&limit=100"
```

```json
{
  "from": 38,
  "to": 42,
  "schemaVersions": { "from": 17, "to": 17 },
  "items": [
    {
      "id": "0b5d6f3e-2d55-4f6c-9b1a-5d2c8e9f1a01",
      "modelId": "5c1e0c9b-8f0e-4a51-b6a5-3e9a2f8d7c10",
      "modelKey": "article",
      "routeKey": "articles",
      "interfaces": [],
      "title": "Why builds pin a snapshot",
      "coverMediaId": "9a4e7c21-6b3d-4f0a-8e15-2c7d9b0f4e63",
      "locales": [
        { "locale": "en", "change": "updated", "revisionId": "c2f1…" },
        { "locale": "fr", "change": "published", "revisionId": "7d90…" }
      ]
    }
  ],
  "nextCursor": null
}
```

| Parameter | Meaning                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `from`    | the snapshot your last build showed                                                                                                              |
| `recent`  | instead of `from`: start where the diff covers the last N entries (1–100) you may read that went live or were updated and are still live at `to` |
| `to`      | the snapshot to compare with; the current one when omitted                                                                                       |
| `limit`   | entries per page, 1–500 (default 100)                                                                                                            |
| `after`   | `nextCursor` from the previous page; pages are ordered by entry ID                                                                               |

Pass exactly one of `from` and `recent` (both or neither is `400 INVALID_QUERY`). `recent` answers "what went
live lately" without knowing a snapshot number: snapshots that changed only the schema, or only models you
can't read, don't count, and the response's `from` says where the window started. It is REST only; GraphQL
`_changes` takes `from`.

An entry is listed with each locale whose live content differs between the two snapshots:

| Live at `from` | Live at `to`                             | `change`      |
| -------------- | ---------------------------------------- | ------------- |
| no             | yes                                      | `published`   |
| yes            | no (unpublished or deleted)              | `unpublished` |
| yes            | yes, a different revision                | `updated`     |
| yes            | yes, the same revision                   | not listed    |
| no             | no (published and taken down in between) | not listed    |

Things to know:

- **Only models your token may read** are reported. With a role whose read access has a row condition
  (owner-only), the condition is checked on the entry as it is now. Apart from `title` and `coverMediaId`
  (read from the revision live at `to`, or at `from` for an unpublished entry; `null` when your token can't
  read that field), the response names entries and locales, never values, so an entry whose only change is
  in a field your token cannot see still shows as `updated`. `revisionId` is the revision live at `to` (at
  `from` when unpublished).
- **Schema changes.** When `schemaVersions.from` and `schemaVersions.to` differ (or either is `null`, for
  snapshots from before Shapio recorded them), fields may have been added, converted or removed without any
  entry being republished. Rebuild the affected models (or everything) instead of trusting the list.
- **Types that extend a type.** A kind's `routeKey` is nested (`posts/guides`), and `modelKey` is its own API
  ID. An entry that [changed kind](content.md#changing-an-entrys-kind) between the two snapshots is reported
  under its kind at `to` (at `from` when it was unpublished). Older snapshots keep it under its old kind, so a
  site that routes by kind should refresh the old route too, and every ancestor's list
  ([cache tags](delivery-api.md#nextjs-cache-tags)).
- **Interfaces.** `interfaces` lists the plural API IDs of the [interfaces](modeling.md#interfaces) the
  entry's type implements, its parents' included (`["featurables"]`; `[]` for none). The entry is also in each
  of those lists, so refresh them too: `shapioTags.changed(entry.routeKey, entry.id, entry.interfaces)` gives
  their [cache tags](delivery-api.md#nextjs-cache-tags).
- **Shared entries.** A workspace that reads [shared entries](workspaces.md#shared-entries) from a home
  workspace takes a new number each time they change there. The diff between two of its numbers lists the
  shared entries that changed in the home between the home snapshots those numbers read, with
  `revisionId: null` (revisions belong to the home). When a content type got its home in between, the home's
  entries are listed as `published`; when its home was cleared, as `unpublished`.
- **Deleting a locale** removes its history, so later diffs no longer mention it.
- `to` beyond the current snapshot is `400 SNAPSHOT_INVALID`; a token or signed-in user who may read no
  model (or an instance with no models yet) gets an empty list; anonymous callers get 401 unless the
  `public` role grants reading something.

The same is available in GraphQL:

```graphql
query Changes($from: Int!, $after: ID) {
  _changes(from: $from, after: $after, first: 100) {
    from
    to
    fromSchemaVersion
    toSchemaVersion
    nextCursor
    nodes {
      id
      modelKey
      routeKey
      locales {
        locale
        change
      }
    }
  }
  _snapshot {
    snapshot
    schemaVersion
    publishedAt
  }
}
```

With `@shapio/client`:

```ts
import { createClient } from '@shapio/client';

const shapio = createClient({ baseUrl: process.env.SHAPIO_URL!, token: process.env.SHAPIO_DELIVERY_TOKEN });
const { snapshot } = await shapio.snapshots.current();
const { items, schemaVersions } = await shapio.snapshots.allChanges({
  from: lastBuiltSnapshot,
  to: snapshot,
});
```

## Skipping builds that change nothing

Inside a build, the [Astro starter](example-site.md) already does per-page work: Astro restores every page
whose data and code are unchanged from the previous build and renders only the rest
([Incremental rebuilds](starters.md#incremental-rebuilds)). The starter's `build:incremental` script decides
whether to build at all. It reads the snapshot of the last build from `dist/build.json` (or
`SHAPIO_FROM_SNAPSHOT`), asks for the changes up to the current snapshot, prints the routes they touch, and
runs the build pinned to the new snapshot, or skips it when nothing this site reads changed:

```sh
npm run build:incremental             # build only if needed
npm run build:incremental -- --dry-run  # just print the routes
```

```text
Snapshots 38 → 42: 2 changed entries; the routes they touch (the build re-renders only pages whose data changed):
  /en/articles/
  /en/articles/why-builds-pin-a-snapshot/
  /fr/articles/
  /fr/articles/why-builds-pin-a-snapshot/
```

It is a local and CI tool, for machines where `dist/` survives between builds. It never skips without a
`dist/` to keep, so on a host that starts each build from a fresh checkout (Cloudflare Pages, Netlify) it
always builds: a skipped build there would leave nothing to deploy.

## Refreshing only what changed (`revalidatePath`)

Server-rendered frameworks with on-demand revalidation can refresh just the changed pages. Point a Shapio
[webhook](publishing.md) for publish events at a route in your app, remember the snapshot you last handled,
and revalidate the routes of the changed entries. The [Next.js starter](starters.md#incremental-rebuilds)
does this end to end (`examples/next/src/app/api/revalidate/route.ts`, with slug lookups, the snapshot kept
across restarts and pinned builds left alone). Subscribe to `shared_entries.changed` too when the site shows
[shared entries](workspaces.md#events-and-deploys) from a home workspace. In outline:

```ts
// app/api/shapio-changed/route.ts
import { revalidatePath } from 'next/cache';
import { createClient, verifyWebhookSignature } from '@shapio/client';

const shapio = createClient({ baseUrl: process.env.SHAPIO_URL!, token: process.env.SHAPIO_DELIVERY_TOKEN });
let lastSnapshot = Number(process.env.SHAPIO_START_SNAPSHOT ?? 0);

export async function POST(request: Request) {
  const check = await verifyWebhookSignature({
    secret: process.env.SHAPIO_WEBHOOK_SECRET!,
    signature: request.headers.get('x-shapio-signature'),
    timestamp: request.headers.get('x-shapio-timestamp'),
    body: await request.text(),
  });
  if (!check.ok) {
    return new Response(check.reason, { status: 401 });
  }
  const { snapshot } = await shapio.snapshots.current();
  const diff = await shapio.snapshots.allChanges({ from: lastSnapshot, to: snapshot });
  if (diff.schemaVersions.from !== diff.schemaVersions.to) {
    revalidatePath('/', 'layout'); // the schema moved: refresh everything
  } else {
    for (const entry of diff.items) {
      if (entry.modelKey === 'article') {
        revalidatePath(`/articles/${entry.id}`);
      }
    }
    if (diff.items.some((entry) => entry.modelKey === 'article')) {
      revalidatePath('/articles');
    }
  }
  lastSnapshot = snapshot;
  return Response.json({ revalidated: diff.items.length, snapshot });
}
```

Keep `lastSnapshot` somewhere durable in production (a KV store or a file); after a restart, starting from an
older snapshot only refreshes a few pages twice.

## Field usage

Delivery reads are counted per token and field (counts only, kept in your database, `USAGE_TRACKING=false`
turns it off). Send `fields=` in your reads: a read without it counts every field as used ("reads the whole
model"), which hides which fields a site really depends on when you review a breaking schema change.
