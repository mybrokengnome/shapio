# Schema sync

Models live in the database of each instance, and every environment can be edited live in the admin,
production included. To keep environments in step and review changes in git, Shapio syncs models with JSON
files the way git syncs commits: **pull**, edit, **apply**, and a rejected apply when the target moved under
you. Nothing is ever locked by default.

All the `shapio schema` commands talk to an instance over HTTP with an admin API token (Settings → API tokens), never to its
database. Give them `--url` and `--token`, or set `SHAPIO_URL` and `SHAPIO_TOKEN`. These commands run from
anywhere, usually your website repo or a laptop, so the examples use `npx @shapio/cms`; inside a project made by
`create-shapio`, `npx shapio` is the same command.

## Pull

```sh
export SHAPIO_URL=https://cms.example.com SHAPIO_TOKEN=shp_…
npx @shapio/cms schema pull
```

```text
Pulled 8 definition(s) of workspace "default" at schema version 12 into schema
```

This writes one canonical JSON file per model, component, and interface (sorted keys, stable IDs, every default
spelled out, so diffs are clean): the ones shared with all workspaces in `schema/models/<apiKey>.json`,
`schema/components/<apiKey>.json`, and `schema/interfaces/<apiKey>.json`, the workspace's own in the same three
folders under `schema/sites/<workspaceKey>/` (see [Several workspaces](#several-workspaces)). It also writes
`.shapio/schema-lock.json`, which records the version, hash and workspace of every definition as pulled. Commit
both.
`--dir` and `--lock` change the paths. Pull refuses to overwrite files you edited and have not applied, unless
you pass `--force`.

## Edit

Change the files (or change a local instance in its admin and pull from it). A new file may leave out IDs; the
instance assigns them on apply and rewrites the file in canonical form.

## Diff and apply

```sh
npx @shapio/cms schema diff     # what apply would do; changes nothing
npx @shapio/cms schema apply
```

```text
model article: update
    + field subtitle
Applied 1 definition(s) at schema version 13.
```

Apply goes through the same change planner as the admin ([Modeling](modeling.md#what-a-change-does)): checks,
background index builds, atomic activation, no restart. It waits for planned changes to activate
(`--no-wait` to return at once, `--wait-timeout <seconds>`, default 600), then updates the lock file and the
files it applied.

### Three-way, per model

For each model, apply compares three versions: the **base** (the lock file), your **file**, and the
**target**'s active definition.

| Your file vs base   | Target vs base | Apply                                                                              |
| ------------------- | -------------- | ---------------------------------------------------------------------------------- |
| unchanged           | anything       | skips it. A change made in production since your pull is **kept**, never reverted. |
| changed             | unchanged      | applies it, guarded by the target's current version                                |
| changed             | changed        | **refuses** and shows both sides, like a rejected push                             |
| identical to target |                | already applied: skips it                                                          |

Any conflict refuses the whole apply and writes nothing:

```text
SCHEMA_SYNC_CONFLICT: The target schema changed since your last pull for some definitions you also changed. Pull, reconcile and apply again.
model article: conflict: changed locally AND on the target since your last pull
    ~ label: "Article" → "Journal article"
    ~ description: "Changed in production" → (unset)
Commit your files, run `shapio schema pull --force`, reconcile with git, then apply again.
```

Commit your files, `shapio schema pull --force` (it overwrites them with the target's definitions and records
the new base), use `git diff` to bring your change back on top of the target's, commit, and apply again.

### Breaking, destructive and deletions

- Changes that break API clients (an API ID or plural API ID change, hiding a field, deleting a field, moving a
  type under another parent) need `--allow-breaking`; destructive conversions need `--allow-destructive`.
- Deleting a file does nothing on the target unless you pass `--prune`. With `--prune`, a model whose file you
  deleted is deleted on the target (guarded the same way: refused if the target changed it since your pull).

`shapio schema diff` says on each breaking line what a client that names the schema version before the change
will see once it is live ([Schema lenses](schema-lenses.md)):

```text
model product: update
    ~ field price apiKey: "price" → "cost" (clients naming an older schema version: keep working)
    ~ field stock type: "integer" → "number" (clients naming an older schema version: some values read empty)
    - field legacySku (clients naming an older schema version: this field reads empty)
```

The wording is "keep working", "some values read empty", "this field reads empty", "lose this content type"
(or component, or interface), or "not covered" for the changes a schema version does not hide.

### Types for your clients

`shapio types generate` writes TypeScript types for the instance's current schema, and with server 0.9.0 or
later the `SCHEMA_VERSION` they describe, for `createClient({ schemaVersion: SCHEMA_VERSION })`:

```sh
npx @shapio/cms types generate --out src/shapio-types.ts
```

```text
Wrote types for schema version 17 (SCHEMA_VERSION 0d5c8f2a-6b1e-4c3d-9f70-2e8a4b6c1d95:17) to src/shapio-types.ts
```

Generate them against the instance your client reads from: the version is only valid there. A client that
passes `SCHEMA_VERSION` keeps working after you apply a breaking change, and moves to the new shape when you
regenerate. `--schema-version <schemaId>:<version>` writes the types of an older version instead, for a client you
have to patch without moving it forward. See [Schema lenses](schema-lenses.md#turning-it-on).

The file is a TypeScript module (`.ts`): `SCHEMA_VERSION` is a constant your code imports. With an `--out` ending
in `.d.ts` (or `.d.mts`, `.d.cts`), the command writes a declaration file instead, with
`export declare const SCHEMA_VERSION: '<schemaId>:<version>';`, which `tsc --strict` accepts; your code then has
to supply the value itself.

### Types that extend a type

A type that extends another ([Modeling](modeling.md#types-that-extend-a-type)) has `extends` in its file:
the parent's stable ID, the way a relation names its target. Its file holds only its own fields; the fields it
inherits stay in the parent's file, and pull never copies them in. The CLI prints names, not IDs:

```text
model guide (extends post): create
    + field timeToComplete
model opinion (extends post): update [BREAKING]
    ~ extends: article → post
    + field summary
```

- **Order doesn't matter.** Apply plans every file together, so a new parent and its new kinds can go in one
  apply, in any order and from any file.
- **A kind matches its parent.** Every pulled file spells out `localized` and `draftAndPublish`. A kind's must
  equal its parent's; otherwise apply refuses with `INHERITED_FLAG_MISMATCH` and the message names the value to
  set.
- **Same place.** A kind's file sits where its parent's does: both in the shared `models/`, or both in one
  workspace's `sites/<key>/models/`. Otherwise apply refuses with `INVALID_PARENT`.
- **Moving a type under another parent** (changing `extends`, adding it to an existing type, or removing it)
  is breaking, so it needs `--allow-breaking`. `schema diff` shows a re-parent as the `extends` change
  only: the fields the type gains and loses are those of the old and new parent's files. When the type loses
  fields that hold values, it also needs `--allow-destructive`.
- **Deleting a parent.** With `--prune`, deleting the file of a type that others extend is refused
  (`HAS_CHILDREN`). Delete its kinds' files, or move them under another type, and apply that first.

The other refusals (`UNKNOWN_PARENT`, `INHERITANCE_CYCLE`, `INHERITANCE_TOO_DEEP`, `INHERITED_FIELD_COLLISION`)
are listed in [Modeling](modeling.md#types-that-extend-a-type). Each prints the file and the property to fix,
and a hint.

### Interfaces

An [interface](modeling.md#interfaces) has its own file in `interfaces/`, with `kind: "interface"`, its
`pluralApiKey`, its contract `fields`, and `display` (`titleFieldId`, `defaultSort`). A type that implements it
lists it in `implements`: the interface's stable ID, the way `extends` names a parent. A relation field's
`settings.target` can be an interface's stable ID, or `*` for any entry. The CLI prints names, not IDs:

```text
interface featurable: update
    + contract field image
model roadmapItem (implements featurable): update
    + implements featurable
    + field image
model homepage: update [BREAKING]
    ~ field spotlight target: blogPost → any entry
```

- **Order doesn't matter.** Apply plans every file together, so a new interface, the types that implement it,
  and the fields they need can go in one apply. Adding a contract field and adding it to every member in the
  same apply is how a contract grows without a refusal.
- **A member must match.** A type that lacks a contract field, or has one that doesn't match, is refused with
  `INTERFACE_FIELD_MISSING` or `INTERFACE_FIELD_MISMATCH`; the message names the field and the interface.
  Renaming or deleting a member's contract field in a file is refused the same way, unless the same apply
  removes the interface from its `implements`.
- **Same place, or shared.** A type in a workspace's folder may implement a shared interface or one in the same
  workspace's `interfaces/`. A shared type may implement shared interfaces only. An interface in a workspace's
  folder can't have a member in another workspace's folder (`INVALID_INTERFACE`).
- **Breaking.** Removing an interface from `implements` is breaking (`--allow-breaking`), and refused while a
  relation to the interface holds entries of that type (`RELATION_VALUES_EXIST`). Widening a relation's target (to an interface its type
  implements, or to `*`) is breaking and keeps the values; narrowing it is also destructive
  (`--allow-destructive`) and clears them.
- **Deleting an interface.** With `--prune`, deleting the file of an interface that types still implement is
  refused (`HAS_MEMBERS`), and so is one that a relation targets. Remove it from their `implements` and point
  the relations elsewhere, and apply that first.

The other refusals (`UNKNOWN_INTERFACE`, `INVALID_INTERFACE_FIELD`) are listed in
[Modeling](modeling.md#interfaces). Each prints the file and the property to fix, and a hint.

### Pull again after upgrading

A newer Shapio can add a property to model definitions and fill it on existing models when it reads them (for
example the plural API ID of collections, `pluralApiKey`). The definitions your instance serves then differ from
the files you pulled with the older version, so their hashes no longer match your lock file, and an apply of
files you also edited is refused as a conflict. After upgrading, run `shapio schema pull` (with `--force` if
you have local edits: commit them first and bring them back with `git diff`), commit, and apply from there.
Applying an older file that only lacks the new property is not a change: it gets the same filled value.

## Several workspaces

Each workspace owns its content types; a content type can also be shared with all workspaces
([Workspaces](workspaces.md)). The schema commands work on one workspace's view at a time: its own definitions
and the shared ones. `--workspace <key>` (or `SHAPIO_WORKSPACE`) names the workspace; without it they use the
token's workspace, else the primary workspace. A workspace's own definitions live under `sites/<key>/`: the
folder keeps its `sites/` name, so trees pulled by older versions stay valid.

```text
schema/
  models/                 shared with all workspaces
  components/
  interfaces/
  sites/
    blog/models/          the blog workspace's own
    blog/interfaces/
    shop/models/          the shop workspace's own
.shapio/schema-lock.json  every definition's version, hash and workspace, and the workspaces the tree covers
```

- `shapio schema pull --workspace blog` writes the shared folders and `sites/blog/`. It replaces only the lock entries
  of those, and removes stale files only there, so pulling `blog` and then `shop` into one tree keeps both.
- `shapio schema apply --workspace blog` sends the shared files and `sites/blog/`, never another workspace's, and
  its base holds only those definitions: `--prune` cannot delete another workspace's content types. A tree
  pulled for other workspaces only is refused (`LOCK_SITE_MISMATCH`): pull the workspace into it first.
- A file's folder decides where a **new** definition is created. Sync never moves an existing one: a file whose
  folder disagrees with the instance (it was shared or kept in one workspace in the admin meanwhile, or you moved
  the file) is refused with `SCOPE_MISMATCH`. Pull to get the instance's layout.
- Changing a shared definition needs schema permission on every workspace. A token of one workspace that applies a tree
  with changed shared files is refused, with each refused definition listed (`FORBIDDEN_SCOPE`), and nothing
  is applied.

To share a workspace's content type with all workspaces, or keep a shared one in one workspace, use
`shapio schema scope`,
then pull to move its file:

```sh
npx @shapio/cms schema scope post --shared --workspace blog   # share blog's post with all workspaces
npx @shapio/cms schema scope post --workspace blog            # keep the shared post in blog only
```

Keeping a shared type in one workspace is refused while other workspaces have entries of it (`SCOPE_IN_USE`,
with the number of entries) or while something shared or in another workspace refers to it. Moving a
workspace's content type straight to another workspace is not a `shapio schema scope` option; it is done
through the API ([Workspaces](workspaces.md#changing-the-scope)). `--version <n>` guards the change with the version you saw (default: the
version the command reads first).

A content type's [home workspace](workspaces.md#shared-entries), where its shared entries live, is set per
instance, in the content type editor or through the API. It is never in schema files or the lock, so
`shapio schema pull` does not write it and `shapio schema apply` never sets, moves, or clears one; change sets
and [pulls between instances](environments.md) never do either. Set the home on each instance yourself. A change
set or schema apply can move a content type into or out of a family that has a home (an `extends` change) only
while the type has no entries; with entries it is refused with `403 HOME_FORBIDDEN`, and so is such a change made
in the editor when it converts entries in the background. Clear the home in the content type editor, make the
change, then set the home again ([Shared entries](workspaces.md#moving-content-and-shapes)).
A content type with a home must stay shared with all workspaces (`SCHEMA_INVALID`, issue
`HOME_REQUIRES_SHARED`).

A lock written before per-workspace schemas (format 1) still works: all its definitions are shared, and it
applies to every workspace. The next pull rewrites it in format 2. An old `shapio` CLI, or a tree without `sites/`, creates
new definitions shared, as before.

## A typical flow

1. Model in a local or staging instance, or edit the JSON.
2. `shapio schema pull` from it, commit, open a pull request.
3. On merge, CI runs `shapio schema apply` against production:

   ```yaml
   # .github/workflows/schema.yml
   on:
     push:
       branches: [main]
       paths: ['schema/**', '.shapio/schema-lock.json']
   jobs:
     apply:
       runs-on: ubuntu-latest
       steps:
         - uses: actions/checkout@v5
         - uses: actions/setup-node@v5
           with: { node-version: 24 }
         - run: npx --yes @shapio/cms schema apply
           env:
             SHAPIO_URL: ${{ vars.SHAPIO_URL }}
             SHAPIO_TOKEN: ${{ secrets.SHAPIO_TOKEN }}
   ```

4. An editor changes a model directly in production? Equally valid: CI's next apply skips that model (unchanged
   in git), or refuses if git changed it too, until someone pulls and reconciles.

## Apply, the admin and change sets

`shapio schema apply` activates the changed definitions directly, through the change planner, all together in
one step: a type never goes live before the parent, interface, relation target or component it references,
whatever the file order. When some change needs index builds or content checks first, every change of the apply
waits for them and goes live with them. It does not create a [change set](change-sets.md).

In the admin, every schema edit goes through a change set. The builder's **Review in a change set** and the
**Schema as code** page (Develop → Schema) save your edits as drafts of an open change set; they go live when the
set ships, in the same snapshot as the entries it publishes. The builder's **Ship now** ships the edit at once
as a one-item change set. The Schema-as-code page reads and writes the same canonical files and makes the same
three-way check against the instance as `apply` (refusing when a definition changed on both sides), so files
edited there and files pulled with the CLI round-trip.

To move schema and content together from one instance to another, ship a change set on one and pull it into the
other ([Environments](environments.md)). The pull goes through the same three-way check per definition, and the
pulled set ships through the receiving workspace's own review.

## Git as a mirror (GitHub write-back)

To get production's live changes into git automatically, add a **GitHub** connection under Deployments →
New connection: owner, repository, branch, `commit` or `pull_request` mode, the directory (`schema` by default)
and a token that can write contents (and pull requests). After each schema change Shapio commits the same files
`schema pull` writes, plus the lock file, to that branch, or opens a pull request from `shapio/schema-sync`.
Bursts of changes coalesce into one commit. Git mirrors production; it never locks it.

A connection belongs to a workspace and writes that workspace's view, as `schema pull --workspace <key>` would:
the shared folders and `sites/<key>/`, and a lock file covering that workspace only. It never removes another
workspace's folder, but the lock file is rewritten for its own workspace, so give each workspace's connection
its own branch or repository.

## Optional: a read-only lock

Teams that want production changed only through `apply` can turn on the lock. The admin then shows models but
refuses changes to them (`423 SCHEMA_READ_ONLY`); `shapio schema apply` keeps working. The lock covers every
workspace's content types. It is off by default and needs the `schema.create` permission from a role on every
workspace:

```sh
curl -X PUT "$SHAPIO_URL/api/admin/schema/settings" \
  -H "Authorization: Bearer $SHAPIO_TOKEN" -H 'Content-Type: application/json' \
  -d '{"readOnly": true, "readOnlyReason": "Change models through git"}'
```

Send `{"readOnly": false}` to lift it.

## Content, too

Schema sync moves models only. To move or back up content, use [`shapio export` and `shapio import`](backup-restore.md#content-export-and-import).
