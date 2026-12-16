# First admin

Shapio ships with no default account and no default password.

## The Setup screen

While no admin account exists, every start logs one line saying where to go:

```text
No admin account yet. Open https://cms.example.com/admin/ to create the owner account.
```

Open `/admin/`; it sends you to the Setup screen. Enter your name, email and a password (at least 12
characters), and a name for your first [workspace](workspaces.md) (prefilled "Default workspace"; you can
rename it later). That creates the first **owner** and signs you in. The workspace's key stays `default`,
whatever its name. Instances set up before 0.8.2 keep the name they already have.

- The first person to complete Setup becomes the owner, as with WordPress, Ghost or Strapi. Two people
  submitting at the same moment cannot both succeed: exactly one owner is created.
- As soon as any admin exists, setup is closed for good.
- Until then, anyone who can reach the server can claim it. Complete Setup right after the first start, or
  use one of the options below if the server is reachable by others before you get there.

## Requiring a setup token (`SETUP_REQUIRE_TOKEN`)

For an install that is exposed to the internet before setup, set `SETUP_REQUIRE_TOKEN=true`. Every start
before setup then issues a one-time setup token and writes it to the log once:

```text
========================================================================
No admin account exists yet. Open https://cms.example.com/admin/setup and enter this one-time setup token
(or run `shapio admin create`):

  One-time setup token: …

========================================================================
```

The Setup screen asks for the token as well.

- The token works once. As soon as any admin exists, setup is closed for good.
- Only a hash of the token is stored. Restarting before setup issues a new token and invalidates the old one.
- Find it with `pm2 logs`, `journalctl -u shapio` or `docker compose logs shapio`. In production the log is
  JSON lines; the token is in the `msg` field, e.g. `docker compose logs shapio | grep -oE 'setup token: [A-Za-z0-9_-]{43}'`.

## Without the browser: `shapio admin create`

On the server (it talks to the database directly):

```sh
SHAPIO_ADMIN_PASSWORD='a long passphrase here' npx shapio admin create --email you@example.com --name "Your Name"
```

Without `SHAPIO_ADMIN_PASSWORD` a strong password is generated and printed once. `--role` picks another
built-in or custom role by its key (default `owner`; the built-in keys are `owner`, `admin`, `editor` and
`read-only`). It needs the migrations applied (`npx shapio migrate`, or start the
server once). Creating the owner this way closes Setup before anyone else can reach it. It does not name the
first workspace; rename it later in Network → Workspaces.

## Roles

| Role      | Can                                                                                                 |
| --------- | --------------------------------------------------------------------------------------------------- |
| Owner     | everything, including managing other owners                                                         |
| Admin     | everything except granting or removing the owner role                                               |
| Editor    | create, edit, publish and delete content in every model; upload media; change sets; trigger deploys |
| Read-only | read content and media                                                                              |

Custom roles (Network → Roles) grant actions per model (`read`, `create`, `update`, `delete`, `publish`,
`schemaManage`), optionally per field, plus instance-wide permissions (`schema.create`, `users.manage`,
`roles.manage`, `tokens.manage`, `audit.read`, `media.*`, `publishing.manage`, `webhooks.manage`,
`deployments.manage`, `deployments.trigger`, `changes.manage`, `changes.ship`, `changes.approve`,
`site.settings`). Everything is denied unless a role grants it. `changes.manage` covers preparing change sets,
snapshots and restore; `changes.ship` covers shipping and scheduling them; `changes.approve` covers signing off
on them in an approval workflow (Network → Approval sets the default, with `sites.manage`); the field-usage
report needs `tokens.manage`.

Network → Roles → **New role** names the role; its page then sets the grants: a table of models (every model
first, then each shared and workspace model) by action, where **Options** limits an action to the admin's own
entries or to some fields, and the instance permissions below it. A field list names fields of that model only;
the server refuses others (`UNKNOWN_FIELD`).

On an instance with several [workspaces](workspaces.md#permissions-and-assignments), a role is assigned in one
workspace or on all workspaces. `schema.create`, `users.manage`, `roles.manage`, `audit.read`, `sites.manage`
and `schemaManage` are network permissions: only roles held on all workspaces grant them. The Owner role is
always held on all workspaces.

## Your team

Network → Users → **Invite user** sends an invitation link (valid 7 days) by email. Each person has one role per
workspace, or one role on all workspaces; Editor on all workspaces is preselected. With a single workspace the
form is just the role. With several, it lists **Access** rows of a workspace (or _All workspaces_) and a role,
one row per workspace. The Owner role isn't offered when inviting: invite them with another role, then an owner
can give them Owner on all workspaces from
the user's row (**Change access**). Password reset emails work the same way (links valid one hour).

### Inviting people without email

Until you configure SMTP (`EMAIL_TRANSPORT=smtp`, see [environment variables](reference/environment.md#email)),
Shapio can't send email: messages are written to the server log instead. You don't need the log to invite
someone, though. Right after you invite them, the Users screen shows their **invitation link** once, with a
copy button. Send it to them yourself (chat, your own email).

- **Copy link** on a pending invitation creates a new link at any time. The earlier link stops working, the
  emailed one included, so only the latest link you shared can be used.
- With SMTP configured, the invitation is emailed as usual, and the "Invitation sent" notice also offers
  **Copy link**.
- Links are never stored: Shapio keeps only a hash, so a lost link can't be shown again. Create a new one.
- Creating a link needs the `users.manage` permission and is recorded in the audit log.

### Resetting someone's password without email

Without SMTP, **Forgot password?** can't reach anyone either. An admin can create a password reset link for
another admin instead: on Network → Users, open the person's row menu and choose **Create reset link**. The link
is shown once, with a copy button. Send it to them yourself.

- The link works once and expires after one hour. Opening it lets them choose a new password, which signs them
  out everywhere.
- Until they use it, their current password and sessions keep working.
- Creating a link makes their earlier reset links stop working, emailed or copied.
- Only active accounts get a link: enable a disabled account first. You can't create one for yourself; change
  your own password in your profile.
- Only owners can create a reset link for an owner.
- Anyone who holds the link can set that person's password, so send it over a private channel.
- Creating a link needs the `users.manage` permission and is recorded in the audit log. Like invitation links,
  only a hash is stored, so a lost link can't be shown again. Create a new one.

## Develop

The sidebar's **Develop** group is for the people who build on Shapio; each item shows only to roles that can
use it.

- **Snapshots**: every publication number, to pin a site build to one ([Change sets](change-sets.md)).
- **Schema as code**: the files `shapio schema pull` writes, edited and checked in the browser
  ([Schema sync](schema-sync.md)).
- **Components**: the reusable groups of fields content types are built from ([Modeling](modeling.md)).
- **API explorer**: every delivery endpoint, sent as a site would send it, with curl and fetch snippets.
- **GraphQL**: GraphiQL on this workspace's schema, with the docs for every type and field
  ([GraphQL](graphql.md#playground)).
- **Live**: who reads what: which content types and fields your sites and apps request.
- **API tokens** and **Webhooks**.

## API tokens

Settings → API tokens creates a token bound to one role. It is shown once; Shapio stores only its hash.

- An **admin** token (bound to an admin role) is what `shapio schema`, `shapio export`, `shapio import` and
  `shapio types` use: `--token shp_…` or `SHAPIO_TOKEN`.
- A **delivery** token (bound to a delivery role, which can only grant `read`) is what your site's build uses
  to read published content. See [Delivery API](delivery-api.md#tokens).

The list shows, under each token's name, when it was last used and, when its latest reads named a
[schema version](schema-lenses.md), which one ("Sends schema version 17").

Tokens belong to the workspace they are created in. An admin with `users.manage` can instead create a
**network** admin token, which works in every workspace ([Workspaces](workspaces.md#api-tokens)).

Tokens stop working while the admin who created them is disabled, and are revoked when that admin is deleted;
Network → Users names them before you confirm, so you can replace a site's delivery token first.

Sessions, rate limits and the audit log: [Security](security.md).

## Appearance

Each person picks how the admin looks, from the account menu (**Theme**) or Settings → **Appearance**; the
signed-out screens have the same menu behind the palette button. You pick one look, and that is it: nothing
follows your operating system.

- Dark: **Shapio** (plum, cream and acid yellow; the default), **Cobalt** (the original cobalt look),
  **Murdered out** (blacked out, nothing light but text and icons) and **Forest** (deep green and lime).
- Light: **Snowed** (white and ice blue) and **Butter** (butter yellow and ink).

A project can add its own themes ([Extensions: admin themes](extensions.md#admin-themes)); they are listed
after these, a theme with both a light and a dark version twice ("Sepia Light", "Sepia Dark").

The choice is saved in this browser only, not in your account: another browser or device starts with Shapio.
It is applied before the page first paints, so there is no flash on load.
