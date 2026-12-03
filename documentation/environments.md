# Environments: pull change sets between instances

Many teams run more than one Shapio instance: one on a laptop, a staging instance, and production. Work is
done and checked on one, then moved to the next. An **environment** connects two of them so that a
[change set](change-sets.md) shipped on one instance can be **pulled** into a workspace of another, schema and
content together.

- **The receiving instance pulls; nothing is pushed.** Production holds a read-only credential for staging, and
  staging holds nothing for production. No instance ever accepts writes from another.
- **A pulled set arrives as an ordinary open change set.** Nothing on the receiving instance changes when you
  pull. The set goes through that workspace's own review, [approval](change-sets.md#approval), and ship, by
  people with rights there, like a set made by hand.
- **Only shipped change sets can be pulled.** What you pull is exactly what went live upstream: the entries the
  set published or unpublished, and its schema changes.

The upstream is the instance you pull from (for production, staging; for staging, a developer's instance). The
receiving instance is the one that pulls. A pull goes from one workspace of the upstream into one workspace of
the receiving instance. Both must run the same major and minor version of Shapio (0.10.x with 0.10.x).

## How a pull goes

1. On the upstream, someone ships a change set, "Spring launch", as they would anyway.
2. On the receiving instance, **Develop → Changes → Incoming** lists the upstream's shipped change sets.
3. You pick one. Shapio runs a **dry run**: what the set would add, change, and remove here, and every conflict
   with what this workspace holds now. Nothing is written.
4. You resolve the conflicts (some by choosing to overwrite, others by fixing things first) and **pull**. The
   set arrives as an open change set with a "Pulled from" banner.
5. You review it and ship it here. Your workspace takes its own snapshot number.

## Set up the upstream

The upstream needs a role that can export shipped change sets and nothing else, and a token for that role.

### A role that can only export

Create a role that holds only the **Let other instances pull shipped change sets** permission
(`changes.export`), under **Settings → Roles**. Owner and Admin hold it, like every permission. Editor and
custom roles do not.

Roles are shared by every workspace, so creating one needs `roles.manage` held on all workspaces: do it in the
admin as an Owner or Admin, or through the API with a network admin token (one created with `"network": true`),
because a token of one workspace is refused.

```sh
curl -X POST "$SHAPIO_URL/api/admin/roles" -H "Authorization: Bearer $SHAPIO_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"key":"change-set-export","name":"Change set export","permissions":[{"action":"changes.export","modelId":null,"condition":null,"fieldIds":null}]}'
```

### A token for it

Create an admin API token for that role in the workspace whose change sets you want to pull (**Settings → API
tokens**, or the API with the workspace named):

```sh
curl -X POST "$SHAPIO_URL/api/admin/tokens?workspace=default" -H "Authorization: Bearer $SHAPIO_TOKEN" \
  -H 'Content-Type: application/json' -d '{"name":"Pulled by production","roleId":"<role id>"}'
```

The answer holds the token once. Keep it for the next step. A token whose role holds `changes.export` and
nothing else is an **export-only** token: it can read the export routes of its workspace (and the health and
version endpoints) and gets `403 FORBIDDEN` on every other route. A person whose roles hold only
`changes.export` is limited the same way, except that they can still read their own session
(`GET /api/admin/auth/me`) and sign out. See [Security](#security).

## Set up the receiving instance

### Add an environment

In the workspace that will pull, open **Deployments → Environments → New environment** (needs
`deployments.manage`) and fill in:

- **Name**: what you call the upstream here, such as `staging`. It must be unique in the workspace.
- **Upstream URL**: the upstream's address, such as `https://staging.example.com`.
- **Upstream workspace**: the key of the upstream workspace to pull from (`default` on a single-workspace
  instance).
- **Read token**: the export-only token from the upstream, typed in, or **From environment**: the name of a
  server variable that holds it.
- **Allow private network** (`--allow-private-network` on `shapio environments add`): only for an upstream on a
  private address (see [Limits](#limits-and-settings)).

A token typed in is stored encrypted with a key derived from `SESSION_SECRET`. A token from a variable stays in
the receiving server's environment, and only the variable's name is stored. The server operator sets three
variables with the same suffix: `SHAPIO_UPSTREAM_TOKEN_<NAME>` holds the token, `SHAPIO_UPSTREAM_URL_<NAME>` the
one upstream URL it may be sent to, and `SHAPIO_UPSTREAM_WORKSPACE_<NAME>` the key of the workspace on this
instance that may use it. An environment can use the token only when its URL and its workspace are those, so
an admin who may manage environments cannot point one at another server, and an admin of another workspace
cannot pull through it. Shapio never returns, logs, or queues the token; the admin and the API only say
whether one is set.

```sh
# in the receiving server's environment, next to its other settings (restart it after a change)
SHAPIO_UPSTREAM_TOKEN_STAGING=shp_…
SHAPIO_UPSTREAM_URL_STAGING=https://staging.example.com
SHAPIO_UPSTREAM_WORKSPACE_STAGING=default
```

From the command line, the token is read from `$SHAPIO_UPSTREAM_TOKEN` (or the variable `--upstream-token-env`
names), never from a flag:

```sh
export SHAPIO_URL=https://cms.example.com SHAPIO_TOKEN=shp_…   # an admin token of the receiving workspace
export SHAPIO_UPSTREAM_TOKEN=shp_…                              # the upstream's export-only token
npx @shapio/cms environments add --name staging \
  --upstream-url https://staging.example.com --upstream-workspace default
```

Or keep the token on the receiving server only, in the variables above, and store just the name:

```sh
npx @shapio/cms environments add --name staging \
  --upstream-url https://staging.example.com --upstream-workspace default \
  --upstream-token-ref SHAPIO_UPSTREAM_TOKEN_STAGING
```

Through the API, a token from a variable is written `${ENV:NAME}`:

```sh
curl -X POST "$SHAPIO_URL/api/admin/environments" -H "Authorization: Bearer $SHAPIO_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"staging","url":"https://staging.example.com","upstreamSiteKey":"default","token":"${ENV:SHAPIO_UPSTREAM_TOKEN_STAGING}"}'
```

Refusals when you add or change an environment:

| Code                            | Why                                                                                                                                                                                                                                                                     |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400 ENVIRONMENT_INSECURE_URL`  | the URL is not `https`, and it is not a private address that the settings below allow                                                                                                                                                                                   |
| `400 ENVIRONMENT_IS_SELF`       | the URL and workspace are this workspace                                                                                                                                                                                                                                |
| `400 ENVIRONMENT_SAME_INSTANCE` | the URL is this instance: change sets move between instances, not between workspaces of one instance                                                                                                                                                                    |
| `400 SECRET_ENV_NOT_ALLOWED`    | the token variable's name does not start with `SHAPIO_UPSTREAM_TOKEN_`, or its `SHAPIO_UPSTREAM_URL_<NAME>` and `SHAPIO_UPSTREAM_WORKSPACE_<NAME>` are not the environment's URL and this workspace's key (one answer for every case: "the server operator must set …") |
| `400 DESTINATION_NOT_ALLOWED`   | the address is private, loopback, or link-local, and outbound requests may not reach it                                                                                                                                                                                 |
| `400 INVALID_ENVIRONMENT`       | the URL or upstream workspace changed without a new token (field `token`)                                                                                                                                                                                               |
| `409 ENVIRONMENT_NAME_TAKEN`    | the workspace already has an environment with that name                                                                                                                                                                                                                 |
| `409 VERSION_CONFLICT`          | the environment changed since you read it (send `expectedVersion`)                                                                                                                                                                                                      |

Changing the URL or the upstream workspace needs the token again, so a stored token is never sent to an address
it was not given for. The URL binding of a token variable is checked again each time the environment is saved,
tested, and used.

### Test it

**Test** (or `environments test`) calls the upstream and checks four things: it answers, it runs the same
major and minor version, the token reads the upstream workspace you named, and the token is export-only.

```sh
npx @shapio/cms environments test staging
# staging (https://staging.example.com)
#   Shapio 0.10.0, workspace default (Default workspace), snapshot 7
#   ok      reach: The upstream answered
#   ok      version: The upstream runs Shapio 0.10.0
#   ok      workspace: The token reads the workspace "default"
#   ok      exportOnly: The token can only export shipped change sets
# Ready to pull from this environment.
```

A token that can do more than export is a warning, not an error: pulls work, but the receiving instance now
stores a credential that could change the upstream. Give it a role with only `changes.export`. A token for
another workspace, a version mismatch, or an upstream that does not answer is an error, and the command exits
with 1.

`environments list` shows each environment and where its token comes from:

```sh
npx @shapio/cms environments list
# staging	https://staging.example.com	workspace default	token stored
# dev	https://dev.internal.example.com	workspace default	token from SHAPIO_UPSTREAM_TOKEN_DEV
```

"token unreadable, set it again" means the stored token can no longer be decrypted, because `SESSION_SECRET`
changed: enter the token again.

`environments remove <name>` deletes an environment. Change sets pulled through it stay. It is refused with
`409 ENVIRONMENT_IN_USE` while a pull from it is running.

## Pull a change set

### See what is incoming

**Develop → Changes** shows **Incoming from staging** (or an **Incoming** menu when the workspace has several
environments). It lists the upstream workspace's shipped change sets, newest first, each marked _Pulled_ (with
the set it arrived as here) or _Not pulled_. Reading this list needs `changes.manage` here.

```sh
npx @shapio/cms incoming staging
# 5b9c5160-…	snapshot 8	2026-12-03T01:10:58.901Z	0 schema changes, 1 entry	About page	not pulled
# 1c3b0459-…	snapshot 2	2026-12-03T01:01:30.674Z	0 schema changes, 2 entries	Spring launch	pulled as 7cf5e4d4-… (shipped)
```

The command prints the newest page; `--all` lists every one.

### The dry run

Open a set from the list (or run `shapio pull` with `--dry-run`) to see what pulling it would do here:

```sh
npx @shapio/cms pull staging "About page" --dry-run
# Pull "About page" (5b9c5160-…, upstream snapshot 8) from staging
# Entries:
#   added     publish article "About us" c842be30-…/en
# No conflicts: ready to pull.
```

The dry run downloads the set and compares it with this workspace as it is now. It lists:

- **Content types and components**: each one the set creates, changes, or deletes, as a diff, with whether the
  change is breaking or destructive here and what [older clients](schema-lenses.md) will see.
- **Entries**: each entry and locale the set publishes or unpublishes, as _added_, _updated_, _unchanged_, or
  a conflict, with a field-by-field diff of this workspace's live content against the upstream's. Each field
  carries its `type` and a readable `summary` of both sides, as the change set review does: rich text as its
  text, media as file names, relations as titles. A related entry's title shows only when your role may read
  that content type's title field (else its ID shows), and an asset's name only when you may read media here or
  the set brings the file.
- **Media**: the files the set's entries use that this instance does not have yet.
- **Rights**: anything your role would need to pull it and does not hold.
- **What shipping will ask for**: the breaking and destructive acknowledgements.

Name a set by its ID or its exact title. When several shipped sets share the title, name it by ID.

### Conflicts

The dry run compares each entry with what this workspace published. The upstream records what the entry was
before its set shipped, and the dry run checks that this workspace still serves exactly that. If it does, the
pull is safe. If not, the entry is a conflict, and the pull is refused until every conflict is resolved. The
comparison covers only the fields the content type has here: a value of a field removed since stays on the
upstream's history but never counts as a change.

Entry conflicts:

| Reason              | What it means                                                                                                                                | What to do                                                                                |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `changedOnTarget`   | this workspace's published content is not what the upstream had before the set: it was changed here, or an earlier change set did not arrive | **Overwrite on this workspace**, pull the earlier set first, or make both sides match     |
| `missingOnTarget`   | the entry was live upstream before this set, and does not exist here                                                                         | **Overwrite on this workspace** creates it; or pull the older set that created it first   |
| `deletedOnTarget`   | the entry was deleted here, and a deleted entry's ID can never be used again                                                                 | see [What pulling cannot do](#what-pulling-cannot-do)                                     |
| `homeElsewhere`     | a [shared entry](workspaces.md#shared-entries) whose home is another workspace of this instance                                              | pull the set into that home workspace                                                     |
| `otherWorkspace`    | the ID belongs to an entry of another workspace here                                                                                         | nothing pulls over another workspace's entry; the dry run shows no title or fields for it |
| `otherModel`        | the entry here is of another content type, or the content type is not in this workspace                                                      | make the content types match                                                              |
| `missingTarget`     | a relation points at an entry this workspace does not have                                                                                   | pull or publish that entry first                                                          |
| `invalidOnTarget`   | the content does not pass this workspace's validation                                                                                        | fix the content type here, or the entry upstream                                          |
| `uniqueTaken`       | a unique field's value is used by another entry here, or by two entries of this set                                                          | change one of the values                                                                  |
| `localeMissing`     | the locale does not exist here                                                                                                               | add the locale first                                                                      |
| `invalidItemIds`    | the entry's repeated items carry malformed or repeated item IDs                                                                              | fix the entry upstream                                                                    |
| `pendingInOtherSet` | another open change set here creates the same entry                                                                                          | ship or discard that set first                                                            |
| `staleOverwrite`    | an overwrite choice is out of date: the entry changed here since the dry run, or the server's `SESSION_SECRET` changed                       | run the dry run again and choose again                                                    |

An unpublish of an entry that does not exist here, or was deleted here, is _unchanged_: there is nothing to
take offline. Singletons are matched by content type, not by ID.

An entry of a content type you may not read in full here (a field list or a row condition on your read grant)
is _restricted_: the dry run says nothing about it, not even whether it exists here, and shows only the
upstream's entry ID and locale. You cannot pull such a set (see [Security](#security)).

This is what a conflict looks like, and how the command line says to resolve it:

```sh
npx @shapio/cms pull staging "Team copy" --dry-run
# Pull "Team copy" (11861789-…, upstream snapshot 11) from staging
# Entries:
#   conflict  publish article "Our team" 73347dd3-…/en: the published content here is not what the upstream had before this set (it changed here, or an earlier change set did not arrive); --overwrite replaces it with the upstream's
#       title: "Team" -> "Our team"
#       body: "Edited in production" -> "The people"
# 1 conflict: nothing is pulled until they are resolved.
# To take the upstream's content for these entries here, pass --overwrite <entry ID>/<locale> for each of:
#   73347dd3-…/en
```

Content type and component conflicts come from the same three-way check `shapio schema apply` makes
([Schema sync](schema-sync.md#three-way-per-model)): `changedOnBoth`, `deletedOnTarget`, `existsOnTarget`, and
`changedOnTargetBeforeDelete`. Pulls add `otherWorkspace` (the ID is a definition of another workspace),
`otherScope` (shared on one side, one workspace's own on the other), `invalid` (the upstream's version does not
pass this workspace's checks), and `definitionDiffers` (below). A set never changes which workspace is the
[home](workspaces.md#shared-entries) of a content type.

Media conflicts: `otherWorkspace` (the asset or folder ID is another workspace's here), `checksum` (this
workspace has another file under the asset's ID), and `typeNotAllowed` (the file's type is not in
`MEDIA_ALLOWED_TYPES` here).

### Overwrite, and the upstream's version

Two kinds of conflict can be resolved by a choice in the dry run:

- **Overwrite on this workspace** on a `changedOnTarget` or `missingOnTarget` entry: the pulled set will
  replace this workspace's live content with the upstream's (or create the entry). The choice is pinned to what
  the dry run showed. If the entry changes here again before you pull, the pull is refused and you look again.
- **Use the upstream's version** on a content type the set's entries need that differs here
  (`definitionDiffers`): the pulled set will update it to the upstream's version, as a schema item you review
  and ship with the set. Nothing changes in the schema until the set ships.

From the command line:

```sh
npx @shapio/cms pull staging "Team copy" --overwrite 73347dd3-…/en
# Pull "Team copy" (11861789-…, upstream snapshot 11) from staging
# Entries:
#   overwrite publish article "Our team" 73347dd3-…/en
#       title: "Team" -> "Our team"
#       body: "Edited in production" -> "The people"
# No conflicts: ready to pull.
# Pulling (pull 0388ad70-…)...
# …
npx @shapio/cms pull staging "Spring launch" --use-upstream article --overwrite 3f1c…/en
```

`--overwrite <entry ID>` without a locale overwrites each of the entry's locales the dry run lists.
`--use-upstream` takes the API ID or ID of the content type.

### Content types the entries need

Schema is often changed live, outside any change set. So a set also carries every content type and component
its entries need: their content type, the types it extends, its interfaces, and the components and relation
targets its fields name. On the receiving workspace each one is:

- **the same**: nothing to do, and it is not listed;
- **missing**: the pulled set creates it ("needed by this set's entries");
- **different**: a `definitionDiffers` conflict with the diff, until you choose **Use the upstream's version**.

### Pull

**Pull** (or `shapio pull` without `--dry-run`) runs the dry run again on the server with your choices, and
refuses if anything new came up (`PROMOTION_REFUSED`, with the plan). Otherwise it downloads the set and its
files and creates the open change set:

```sh
npx @shapio/cms pull staging "About page"
# Pull "About page" (5b9c5160-…, upstream snapshot 8) from staging
# Entries:
#   added     publish article "About us" c842be30-…/en
# No conflicts: ready to pull.
# Pulling (pull d1a04e17-…)...
#   queued
#   done
# Arrived as open change set 7ba5e83d-….
# Review and ship it like any change set (or pull with --ship).
```

A pull runs in the background (queued, fetching, planning, transferring, creating, then done, refused, failed,
or canceled). It can be canceled until it starts creating the set. A set pulls into a workspace once: pulling it
again is refused with `409 PROMOTION_ALREADY_PULLED`, naming the set it arrived as, until that set is
discarded. The dry run says so too: it answers with `alreadyPulled` (`{ changeSetId, status }`) and an empty
plan, and the command line prints "Already pulled (change set …, status shipped): nothing to pull again." and
exits with 2.

A pull that would change nothing here (every item is already as the set leaves it, such as an unpublish of an
entry this workspace never had) ends _done_ without creating a set (`nothingToChange: true`), so a later pull
of the same set is not blocked:

```sh
npx @shapio/cms pull staging "Take legal down"
# Pull "Take legal down" (a3108687-…, upstream snapshot 7) from staging
# Entries:
#   unchanged unpublish article fee98d01-…/en
# No conflicts: ready to pull.
# Pulling (pull 82b9a2ff-…)...
#   queued
#   done
# Nothing to change here: this workspace already matches what the set leaves. No change set was created.
```

## Review and ship

The arrived set is a normal open change set: same review, checks, consumers, approval, schedule, and ship. A
banner says where it came from ("Pulled from staging, workspace default"). Its title and description are the
upstream's.

```sh
curl -X POST "$SHAPIO_URL/api/admin/change-sets/<set id>/ship" -H "Authorization: Bearer $SHAPIO_TOKEN" \
  -H 'Content-Type: application/json' -d '{"expectedVersion":1}'
```

`shapio pull … --ship` ships it right after the pull, with `--allow-breaking` and `--allow-destructive` for
the acknowledgements; where the workspace [requires approval](change-sets.md#approval), the ship is refused
until the set is approved.

### Entries that changed here since the pull

The ship checks every pulled entry again. If one was published here after the pull (and was not one you chose
to overwrite), the ship is refused with `409 PROMOTION_TARGET_MOVED`: "Entry … (en) changed on this workspace
since the change set was pulled". Like every refused ship, its `details` name the item that stopped it in `ref`
and carry the reason in `cause`:

```json
{
  "error": {
    "code": "PROMOTION_TARGET_MOVED",
    "message": "Entry e9fc3046-… (en) changed on this workspace since the change set was pulled",
    "details": {
      "ref": "32123dc7-…",
      "cause": {
        "items": [{ "itemId": "32123dc7-…", "entryId": "e9fc3046-…", "locale": "en" }],
        "hidden": 0
      }
    }
  }
}
```

`cause.items` lists the entries you may read in full (`itemId`, `entryId`, `locale`), and `cause.hidden` counts
the others. Nothing goes live, and the set stays open. Run the dry run again to see what
changed, then discard the set and pull again (choosing overwrite where you want it), or make those entries
match and ship.

### Drafts

A pulled publish moves the entry's live content. Its draft follows only when the draft had no unpublished
edits: it was not autosaved and equals what was live before the ship. Otherwise the draft is kept as it was,
the set's timeline shows _draft kept_ for that entry, and the `change_set.shipped` webhook lists it in
`draftKept`. The editor's unpublished work is never lost.

### New entries

An entry the set creates does not exist here until the set ships. The ship creates it with the upstream's
entry ID and this instance's creation time. Shipping such a set needs `create` on the entry's content type
(`403 FORBIDDEN` otherwise, and nothing is created). If an entry with that ID exists anywhere on this instance
by then (another pulled set created it first), the ship is refused with `409 PROMOTION_TARGET_MOVED`.

### IDs

- **Entry and asset IDs** are the same on both instances, so links, relations, and
  [visual editing](visual-editing.md) keep working across environments.
- **Revision IDs, timestamps, and snapshot numbers** are the receiving instance's own. Snapshot 8 upstream may
  ship as snapshot 7 here.
- **Item IDs** of repeated components and lists ([Writes](delivery-api.md#writes)): once the upstream has
  saved an entry, its items carry stored IDs, and those win: after the ship, clients here see the upstream's
  item IDs. Items stored before Shapio kept item IDs have none, and each instance derives its own, so they
  differ between instances. A client here that still holds an item ID the ship replaced gets
  `UNKNOWN_ITEM_ID` on its next write: it reads the entry again and retries.

## Chains and provenance

Pulls chain: production pulls from staging, which pulled from a developer's instance. Each pulled set records
where it came from:

- **origin**: the instance, workspace, set, and snapshot where the set was first shipped;
- **via**: each instance it passed through on the way, in order.

The admin shows "Pulled from staging" on the set, and the incoming list shows "Pulled there from dev" for a
set the upstream itself pulled. The CLI prints the origin:

```sh
npx @shapio/cms pull production "Spring launch" --ship
# … first shipped on https://dev.example.com (workspace default) as 1c3b0459-…
```

Only the last hop (the environment you pulled from) is checked by this instance. Every earlier hop is what the
upstream reported, and is marked `reportedByUpstream: true`. A chain is at most 32 hops.

## Media

Files the set's entries use and this instance lacks travel with the set:

- they are downloaded while the pull runs, checked against the size and SHA-256 checksum the upstream sent,
  and held to `MEDIA_MAX_UPLOAD_BYTES`;
- each file's type is decided from its bytes, as an upload's is (`MEDIA_ALLOWED_TYPES`); a file that is not an
  allowed type fails the pull;
- they are staged under a private key this instance makes, and no media asset exists for them yet: nothing
  serves, lists, or links them;
- the ship creates the folders and assets (it needs `media.write`, or it is refused with `403 FORBIDDEN`).

Discarding the set deletes its staged files. A file the instance already has, with the same checksum, is not
downloaded again. Alt text, captions, and folders are the upstream's at the time of the pull.

## Command line

| Command                                             | What                                                                                          |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `shapio environments list`                          | the workspace's environments                                                                  |
| `shapio environments add --name … --upstream-url …` | add one (`--upstream-workspace`, the token from `$SHAPIO_UPSTREAM_TOKEN` or a ref)            |
| `shapio environments test <name>`                   | the four checks                                                                               |
| `shapio environments remove <name>`                 | delete one                                                                                    |
| `shapio incoming <environment> [--all]`             | the upstream's shipped change sets                                                            |
| `shapio pull <environment> <set ID or title>`       | dry run, then pull (`--dry-run`, `--overwrite`, `--use-upstream`, `--ship`, `--wait-timeout`) |

They connect like `shapio export` (`--url`, `--token`, `--workspace`, or `SHAPIO_URL`, `SHAPIO_TOKEN`,
`SHAPIO_WORKSPACE`), with an admin token of the receiving workspace. `shapio pull` waits up to 600 seconds for
the pull (`--wait-timeout`). It exits with 0 when done, 1 on an error or a refusal, and 2 on conflicts (nothing
was pulled, or the ship found the workspace changed since the pull). Full flags:
[CLI reference](reference/cli.md#shapio-pull).

## Agents (MCP)

The [MCP server](mcp.md) has `environments_list`, `environments_incoming`, `change_sets_pull`, and
`change_sets_pull_status`. `change_sets_pull` runs the dry run unless it is given `confirm: true`; it takes
`overwrite` (`[{ entryId, locale? }]`) and `useUpstream` (API IDs). It never ships: the pulled set waits for
review like any set an agent prepares.

## API

All on the receiving instance, except `promotion-export`, which the receiving instance calls on the upstream.

| Endpoint                                                 | Needs                                    | What                                                                               |
| -------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------- |
| `GET /api/admin/environments`, `GET …/:id`               | `changes.manage` or `deployments.manage` | environments (the token is never returned: `hasSecret`, `secretEnvRef`)            |
| `POST /api/admin/environments`                           | `deployments.manage`                     | `{ name, url, upstreamSiteKey, token, allowPrivateNetwork?, enabled?, position? }` |
| `PATCH`, `DELETE /api/admin/environments/:id`            | `deployments.manage`                     | change (with `expectedVersion`) or delete                                          |
| `POST /api/admin/environments/:id/test`                  | `changes.manage` or `deployments.manage` | the checks: `{ ok, checks: [{ name, ok, level, code, message }], upstream }`       |
| `GET /api/admin/environments/:id/incoming`               | `changes.manage`                         | the upstream's shipped sets (`cursor`), each with `pulled`                         |
| `POST /api/admin/environments/:id/dry-run`               | `changes.manage`                         | `{ changeSetId, overwrite? }`: the plan, `ok` when it can be pulled                |
| `POST /api/admin/promotions`                             | `changes.manage`                         | `{ environmentId, changeSetId, overwrite? }`: starts a pull (`202`)                |
| `GET /api/admin/promotions`, `GET …/:id`                 | `changes.manage`                         | pulls (`changeSetId`, `environmentId` filters) and one pull                        |
| `POST /api/admin/promotions/:id/cancel`                  | `changes.manage`                         | cancel a pull that has not started creating its set                                |
| `GET /api/admin/promotion-export/capabilities`           | `changes.export` (upstream)              | version, workspace, schema version, snapshot, `exportOnly`                         |
| `GET /api/admin/promotion-export/change-sets`            | `changes.export` (upstream)              | shipped sets (`cursor`, `limit` up to 100)                                         |
| `GET /api/admin/promotion-export/change-sets/:id/bundle` | `changes.export` (upstream)              | one shipped set as NDJSON                                                          |
| `GET …/change-sets/:id/media/:assetId`                   | `changes.export` (upstream)              | one file the set uses                                                              |

```sh
# Dry run: the plan lists each entry with a targetPin
curl -X POST "$SHAPIO_URL/api/admin/environments/<environment id>/dry-run" -H "Authorization: Bearer $SHAPIO_TOKEN" \
  -H 'Content-Type: application/json' -d '{"changeSetId":"<upstream change set id>"}'

# Pull, overwriting one entry with the pin the dry run gave
curl -X POST "$SHAPIO_URL/api/admin/promotions" -H "Authorization: Bearer $SHAPIO_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"environmentId":"<environment id>","changeSetId":"<upstream change set id>","overwrite":[{"entryId":"<entry id>","locale":"en","targetPin":"pin:…"}]}'

# Follow it until status is done (changeSetId is the arrived set), refused, failed, or canceled
curl "$SHAPIO_URL/api/admin/promotions/<pull id>" -H "Authorization: Bearer $SHAPIO_TOKEN"
```

An `overwrite` item is `{ entryId, locale, targetPin }` for an entry or `{ definitionId, targetPin }` for
**Use the upstream's version**, with the `targetPin` from the dry run (at most 5,000). A pin is an opaque
`pin:` value, never a hash of your content.

Each environment's `version` guards changes; `secretUnreadable: true` means the stored token can no longer be
decrypted (`SESSION_SECRET` changed): enter it again. A pull's `error` is `{ code, message, details? }`.

Other errors:

| Code                             | When                                                                                                                               |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `404 ENVIRONMENT_NOT_FOUND`      | no such environment in this workspace                                                                                              |
| `409 ENVIRONMENT_DISABLED`       | the environment is turned off                                                                                                      |
| `409 ENVIRONMENT_TOKEN_MISSING`  | its token cannot be read: enter it again, or set the variable                                                                      |
| `409 PROMOTION_VERSION_MISMATCH` | the two instances run different major or minor versions                                                                            |
| `409 PROMOTION_NOT_EXPORTABLE`   | the upstream cannot export that set (no snapshot, or its schema history predates 0.9.0)                                            |
| `409 PROMOTION_NOT_CANCELABLE`   | the pull is past the point where it can be canceled                                                                                |
| `413 PROMOTION_TOO_LARGE`        | the set is over one of the [limits](#limits-and-settings)                                                                          |
| `429 PROMOTION_DRY_RUN_BUSY`     | another dry run of yours is running in this workspace, or four dry runs are running on this server (`details.retryAfter`, seconds) |
| `504 PROMOTION_DRY_RUN_TIMEOUT`  | the dry run took longer than `PROMOTION_DRY_RUN_TIMEOUT_MS`                                                                        |
| `429 PROMOTION_UPSTREAM_BUSY`    | the upstream is rate limiting this instance (`details.retryAfter`, seconds)                                                        |
| `413 PROMOTION_STAGED_LIMIT`     | the pull's files would take the workspace past `PROMOTION_STAGED_MAX_BYTES`: ship or discard pulled sets first                     |
| `429 RATE_LIMITED`               | too many calls (see below)                                                                                                         |
| `502 PROMOTION_UPSTREAM_FAILED`  | the upstream answered with an error, refused the token, or sent something that is not a set                                        |
| `PROMOTION_BUNDLE_INVALID`       | the upstream sent a bundle that does not parse                                                                                     |
| `PROMOTION_BUNDLE_CHANGED`       | a retried pull got a different bundle than its first try                                                                           |
| `PROMOTION_TIMED_OUT`            | the pull ran past a deadline                                                                                                       |
| `PROMOTION_REFUSED`              | the pull found conflicts or rights it lacks; nothing was pulled (the plan is attached)                                             |

The upstream's own error text is never shown: this instance answers with its own message for each kind of
refusal (an invalid or revoked token, a token without `changes.export` on that workspace, no such set), and a
generic one otherwise.

## Webhooks and audit

- `change_set.pulled` fires on the receiving workspace when a set arrives: `{ changeSetId, title, promotionId,
environmentName, upstreamChangeSetId }`. Shipping it fires the usual `change_set.shipped`
  ([Webhooks](change-sets.md#webhooks)).
- The audit log records `environment.create`, `environment.update`, `environment.delete`,
  `promotion.request`, `promotion.pulled`, and `promotion.cancel` here, and `change_set.export` on the upstream
  each time a set is downloaded.

## Limits and settings

| Limit                                   | Value                                                                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Bundle size                             | `PROMOTION_MAX_BUNDLE_BYTES`, default 32 MiB, from 1 MiB to 256 MiB                                                                                                |
| Entry items in one set                  | 5,000                                                                                                                                                              |
| Content types and components in one set | 500 (the set's own and the ones its entries need)                                                                                                                  |
| Media files in one set                  | 500, each within `MEDIA_MAX_UPLOAD_BYTES`                                                                                                                          |
| Hops in a chain                         | 32                                                                                                                                                                 |
| Deadlines                               | 60 seconds per request, 10 minutes per bundle or file download, 30 minutes per pull                                                                                |
| Dry run                                 | `PROMOTION_DRY_RUN_TIMEOUT_MS`, default 60 seconds (5 seconds to 10 minutes); one at a time per person and workspace, four at a time per server process            |
| Staged media                            | `PROMOTION_STAGED_MAX_BYTES`, default 1 GiB per workspace, for files of pulled sets not yet shipped or discarded                                                   |
| Token variables                         | `SHAPIO_UPSTREAM_TOKEN_<NAME>`, usable only with `SHAPIO_UPSTREAM_URL_<NAME>` (the environment's URL) and `SHAPIO_UPSTREAM_WORKSPACE_<NAME>` (the workspace's key) |
| Same version                            | both instances on the same major and minor version                                                                                                                 |

The receiving instance holds a parsed bundle in memory while it plans, about five times its size at the peak,
so raise `PROMOTION_MAX_BUNDLE_BYTES` with care.

**Rate limits.** On the receiving instance, testing an environment, listing incoming sets, a dry run, and
starting a pull count together: `PROMOTION_RATE_LIMIT_MAX` (default 30) per minute for each admin or admin
token. Adding, changing, and deleting environments: 60 per minute per address. On the upstream, each token
may read the set list and capabilities 120 times, download 20 bundles, and download 600 files per minute. A
dry run that hits the upstream's limit answers `429 PROMOTION_UPSTREAM_BUSY` with `details.retryAfter`
(seconds). A pull waits and tries again,
for up to two hours after it started; past that it fails with `PROMOTION_TIMED_OUT`.

**https.** The upstream URL must be `https`. Plain `http` is allowed only to a private address, when the
address is in `OUTBOUND_PRIVATE_NETWORK_ALLOWLIST` and the environment has **Allow private network** on (as
for [webhooks](publishing.md#outbound-requests-and-private-networks)). Redirects are never followed, and
every request goes to the address checked when it started. From the command line, turn it on when you add the
environment:

```sh
npx @shapio/cms environments add --name staging \
  --upstream-url http://10.0.0.12:4300 --upstream-workspace default --allow-private-network
```

## Security

**Why pull.** The instance you care most about, production, never accepts anything from another instance.
It holds a read-only credential for the instance below it and decides when to read, and what it reads becomes
a change set its own people review and ship. Pushing would mean every lower instance holds a credential that
can change production, which is the reverse of what you want.

**What a leaked export-only token can read.** The token reaches the export routes of one upstream workspace
(plus the health and version endpoints) and gets `403` on every other route, in every workspace. With it, someone can read:

- the workspace's key and name, its Shapio version, schema version, and current snapshot number;
- the list of its shipped change sets (title, when, counts, and provenance);
- for each shipped set, its bundle: the definitions it changed and the ones its entries need, the published
  content of each entry it published as it was right after the ship, a fingerprint of what each entry was
  before, and which entries it unpublished (drafts are never in a bundle);
- the media files those sets' entries use, private files included.

It cannot read drafts, other entries, users, tokens, or settings, and it cannot write anything. A network
export-only token reads this for every workspace. Revoke a leaked token on the upstream. A token whose role
holds `changes.export` and anything else is an ordinary admin token, which is why **Test** warns about it.

**What a compromised upstream can do.** It can offer any content and schema it likes as a "shipped change
set". The receiving instance treats it as untrusted input:

- Nothing goes live until someone with rights on the receiving workspace reviews and ships it. Schema changes
  show as diffs, with the breaking and destructive acknowledgements this workspace asks for.
- It cannot overwrite entries changed here unless the person pulling chooses to, per entry, after seeing the
  diff. It cannot reach entries, assets, or content types of another workspace (`otherWorkspace`), or change
  a content type's home.
- Pulled content is cut to the content type's fields and validated against this workspace's schema. Item IDs
  are checked. Files are typed from their bytes, size-capped, and written under keys this instance makes.
- Bundle size, line length, nesting depth, item counts, and every request's time are capped. The upstream's error
  text is never shown. Redirects are not followed.
- It can lie about earlier hops in a chain. Those are marked `reportedByUpstream`.

It cannot make the receiving instance call any other address than the environment's URL.

**What an admin of the receiving workspace can do with a token.** Someone with `deployments.manage` can add
environments, but cannot read a stored token, and changing an environment's URL or workspace requires typing a
token again. A token kept in a server variable can only be sent to the URL the operator bound it to with
`SHAPIO_UPSTREAM_URL_<NAME>`, and only by the workspace named in `SHAPIO_UPSTREAM_WORKSPACE_<NAME>`.

**Rights on the receiving instance.**

| To                                  | You need                                                                                                   |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| add, change, or delete environments | `deployments.manage`                                                                                       |
| see environments, test them         | `changes.manage` or `deployments.manage`                                                                   |
| list incoming sets, dry run, pull   | `changes.manage`, plus what the set needs (below)                                                          |
| ship the arrived set                | what any ship needs (`changes.ship`, `publish`), plus `create` for new entries and `media.write` for files |

A pull needs, for each content type whose entries it touches, read and write grants on every field with no
row condition ("Pulling needs a read grant on every field of this model, with no row condition", and the same
for write), because the puller writes every field and the plan describes every entry. It also needs `create`
on content types it adds entries to. Schema changes need the same schema rights as editing those definitions
in the admin: in this workspace for its own content types, on every workspace for shared ones. While the
schema [read-only lock](schema-sync.md#optional-a-read-only-lock) is on, a set with schema changes cannot be
pulled. A missing right is listed in the dry run and refuses the pull.

**What the dry run hides.** An entry of a content type you may not read in full here is _restricted_: the plan
says nothing about it that depends on this instance (no reason, title, pin, or fields), the same answer whether
or not it exists here. A definition's body is shown only if you may read it. If you lack any right the pull
needs, the dry run shows the refusals, conflicts, and counts, and no content at all. An entry of another
workspace shows no title or fields. A bundle that names the same entry and locale, or definition, twice is
refused as invalid, so an upstream cannot test guesses about content here. The record a finished pull keeps
(`plan` on the pull) holds IDs, statuses, and counts only, and each reader sees entries of content types they may
not read in full only as a count (`restrictedEntries`).

## What pulling cannot do

- **Bring back an entry deleted here.** A deleted entry keeps its ID for good, so a publish of it is
  `deletedOnTarget` and cannot be overwritten. To bring it back, duplicate the entry on the upstream, and pull
  a change set that publishes the copy.
- **Catch collisions between two open pulled sets in the dry run.** Two pulled sets that create the same entry,
  or publish the same unique value, both pull cleanly. The second to ship is refused
  (`PROMOTION_TARGET_MOVED`, or the unique check).
- **Pull a set twice** into the same workspace, until the first arrival is discarded.
- **Pull between workspaces of one instance.** Environments connect instances. Within one instance, use
  [shared entries](workspaces.md#shared-entries) or a shared content type.
- **Pull unshipped work.** Ship it upstream first.
- **Move users, roles, tokens, webhooks, or settings.** Only schema, entries, and media files travel. To
  copy a whole workspace, use [export and import](backup-restore.md#content-export-and-import).
- **Change a home.** Homes are set per instance ([Schema sync](schema-sync.md#several-workspaces)). Pull a
  set with shared entries into the workspace that is their home here.
