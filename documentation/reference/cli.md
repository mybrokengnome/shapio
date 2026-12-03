# CLI reference

<!-- Generated from the `shapio` command definitions by `pnpm docs:reference`. Do not edit by hand. -->

One command, `shapio`, ships with the `@shapio/cms` npm package (and the Docker image). Run it with `npx shapio`
in a project made by `create-shapio`, or `docker compose exec shapio node node_modules/@shapio/cms/dist/cli.js` in
the container. `shapio help` lists the commands.

Anywhere else (a website repo, a folder holding an export, CI), run it as `npx @shapio/cms`: the package is
scoped, so a bare `npx shapio` finds nothing outside a project that installs it. The arguments are the same.

- **Server commands** run on the machine that runs Shapio: they read its environment variables (and a `.env`
  in the working directory) and talk to its database directly.
- **Remote commands** talk to a running instance over HTTP, never to its database. They take `--url` (default
  `$SHAPIO_URL`, else `http://localhost:4300`, including any `BASE_PATH`) and `--token` (default
  `$SHAPIO_TOKEN`): an admin API token from Settings → API tokens. They work from a laptop or CI.

Variables only the CLI reads:

| Variable | Used by | Meaning |
| --- | --- | --- |
| `SHAPIO_URL` | remote commands | The instance to talk to. |
| `SHAPIO_TOKEN` | remote commands | An admin API token. |
| `SHAPIO_WORKSPACE` | remote commands, `shapio mcp` | The workspace key to work on (`--workspace` overrides it); default: the token’s workspace, else the primary workspace. `SHAPIO_SITE` is also accepted. |
| `SHAPIO_ADMIN_PASSWORD` | `shapio admin create` | The new admin’s password; without it one is generated and printed once. |

## Server commands

### shapio start

Run the API server (and the inline worker unless WORKER_MODE=dedicated).

```text
shapio start
```

### shapio worker

Run the job worker as its own process (for WORKER_MODE=dedicated).

```text
shapio worker
```

### shapio migrate

Apply pending database migrations, then exit.

```text
shapio migrate
```

### shapio backup

Copy a SQLite database to a new file while Shapio runs (backup <file>; PostgreSQL uses pg_dump, MySQL mysqldump).

```text
shapio backup <file>
```

### shapio healthcheck

Exit 0 if this host's Shapio answers /api/ready (for Docker HEALTHCHECK and process monitors).

```text
shapio healthcheck
```

### shapio version

Print the Shapio version.

```text
shapio version
```

### shapio admin

Create an admin account directly in the database (admin create --email ...).

```text
shapio admin create --email <email> [--name <name>] [--role <role key, default owner>]
  The password is read from SHAPIO_ADMIN_PASSWORD; without it a strong one is generated and printed once.
```

### shapio media

Move stored media between local disk and S3 (media migrate --from local --to s3).

```text
shapio media migrate --from <local|s3> --to <local|s3> [--delete-source]
  Copies every asset and its variants to the other storage, verifies checksums and switches each asset
  over in its own transaction, while the server keeps running. Safe to interrupt and re-run.
  Needs MEDIA_PATH and the STORAGE_S3_* settings. Afterwards set STORAGE_DRIVER to the new driver.
```

### shapio mcp

Print the configuration that connects Claude Code, Cursor, Claude Desktop or any MCP client through @shapio/mcp.

```text
shapio mcp [--url <Shapio URL>] [--client claude-code|cursor|claude-desktop|generic] [--allow-ship] [--workspace <key>]
  Prints the MCP client configuration for @shapio/mcp. The URL defaults to SHAPIO_URL, then
  PUBLIC_URL + BASE_PATH. --workspace (default: SHAPIO_WORKSPACE) names the workspace the server works on,
  for instances with several; default: the token's workspace, else the primary workspace. --client generic
  prints the stdio server definition any MCP client takes.
  Create an admin API token whose role has neither "changes.ship" nor "changes.approve" and paste it in
  place of the placeholder: agents prepare change sets, people approve and ship them.
```

### shapio workspaces

List, create, or make primary workspaces directly in the database (workspaces list | workspaces create --key ... --name ... | workspaces make-primary --key ...).

```text
shapio workspaces list
shapio workspaces create --key <key> --name <name>
shapio workspaces make-primary --key <key>
  Lists, creates, or makes primary workspaces directly in the database (workspaces share the admins, roles
  and shared content types; each has its own content types, content, media, tokens and snapshots). Keys are
  lower case and fixed once created. The primary workspace answers requests that name no workspace; making
  another workspace primary takes effect right away, and the former primary can then be deleted once it is
  empty.
```

### shapio extensions

Validate shapio.config and list its hooks, routes, services, jobs and editors (extensions check).

```text
shapio extensions check
  Loads shapio.config (SHAPIO_CONFIG_PATH, else the working directory), validates it and lists its hooks,
  routes, services, jobs and editors. Exits 1 on any problem. Needs no database.
```

## Remote commands

### shapio status

Check that a Shapio instance is ready and show its version.

```text
shapio status [--url <origin>]   (defaults to $SHAPIO_URL or http://localhost:4300)
```

### shapio schema

Sync models, components, and interfaces with schema files: pull | diff | apply | scope.

```text
shapio schema <pull|diff|apply|scope> [options]
```

```text
Usage:
  shapio schema pull [--url <origin>] [--token <admin token>] [--workspace <key>] [--dir schema] [--lock .shapio/schema-lock.json] [--force]
      Write a workspace’s models, components, and interfaces (shared and its own) to schema files and the lock file
  shapio schema diff [--url <origin>] [--token <admin token>] [--workspace <key>] [--dir schema] [--lock .shapio/schema-lock.json] [--prune]
      Show what `shapio schema apply` would change on the instance (dry run)
  shapio schema apply [--url <origin>] [--token <admin token>] [--workspace <key>] [--dir schema] [--lock .shapio/schema-lock.json] [--prune] [--allow-breaking] [--allow-destructive] [--no-wait] [--wait-timeout <s>]
      Apply local schema files to the instance live (three-way, per model; refuses on conflicts)
  shapio schema scope <apiKey> (--workspace <key> | --shared [--workspace <key>]) [--url <origin>] [--token <admin token>] [--version <n>]
      Keep a shared model, component, or interface in one workspace (--workspace), or share a workspace’s with all workspaces (--shared)
```

### shapio types

Generate TypeScript types from the active schema: generate.

```text
shapio types generate [options]
```

```text
Usage:
  shapio types generate [--url <origin>] [--token <admin token>] [--out shapio-types.ts] [--schema-version <schemaId>:<version>]
      Write TypeScript types for the instance’s models and components
```

### shapio export

Export schema, locales, roles, content and media metadata to a bundle file (--with-media: tar with files).

```text
shapio export [--url <origin>] [--token <admin token>] [--workspace <key>] [--with-media] [--heads-only] [--include-users] <file>
  Exports one workspace's content (--workspace or SHAPIO_WORKSPACE; default: the token's workspace, else the
  primary workspace).
```

### shapio import

Import a bundle, or a WordPress or Strapi export (import wordpress|strapi).

```text
shapio import [--url <origin>] [--token <admin token>] [--workspace <key>] [--dry-run] [--prune] [--no-wait] <file>
  Plans the import (--dry-run stops there) and refuses it, writing nothing, on any conflict.
  An import never changes an existing model: a model the target has in another form is a conflict.
  Reconcile the schema first: `shapio schema pull` from the target, merge the bundle's models into the
  files (git diff), `shapio schema apply`, then import again.
  --workspace (or SHAPIO_WORKSPACE) names the workspace the bundle goes to; default: the token's workspace,
  else the primary workspace.

shapio import wordpress <export.xml> --plan <dir> [--workspace <key> | --shared] [--url <origin> --token <admin token>] [--force]
       shapio import wordpress --map <dir> [--url <origin>] [--token <admin token>] [--workspace <key>] [--media-dir <uploads dir>]
  --plan reads the export and writes the planned models (<dir>/schema) and <dir>/import-map.json.
  With --url it checks the planned API IDs against that instance and renames clashes (tag → tagItem);
  without it, it sends nothing.
  The models belong to one workspace (<dir>/schema/sites/<key>/): --workspace (or SHAPIO_WORKSPACE), else
  with --url the token's workspace or the primary workspace, else the built-in workspace ("default");
  --shared shares them with all workspaces (applying them needs a network admin token).
  --map without --workspace imports into the planned workspace.
  Apply the models with `shapio schema apply --dir <dir>/schema --lock <dir>/schema-lock.json [--workspace <key>]`, then run --map:
  it uploads the media (downloaded from the WordPress site, or read from --media-dir, a copy of
  wp-content/uploads), creates every post and page as a draft, and opens change sets with the published
  ones. Re-run --map to resume.

shapio import strapi <export.tar[.gz[.enc]]> --plan <dir> [--key <encryption key>] [--workspace <key> | --shared] [--url <origin> --token <admin token>] [--force]
       shapio import strapi --map <dir> [--url <origin>] [--token <admin token>] [--workspace <key>]
  --plan unpacks the export into <dir>/source (--key for an encrypted export) and writes the planned models
  and components (<dir>/schema) and <dir>/import-map.json. With --url it checks the planned API IDs against
  that instance and renames clashes (seo → seoItem); without it, it sends nothing. They belong to one
  workspace (<dir>/schema/sites/<key>/): --workspace (or SHAPIO_WORKSPACE), else with --url the token's
  workspace or the primary workspace, else the built-in workspace ("default"); --shared shares them with all
  workspaces (applying them needs a network admin token). --map without --workspace imports into the
  planned workspace. Apply the schema with
  `shapio schema apply --dir <dir>/schema --lock <dir>/schema-lock.json [--workspace <key>]`, then run --map:
  it uploads the media, creates every document as a draft and opens change sets with the published ones.
  Strapi 5 only.
```

### shapio environments

Manage the environments this workspace pulls change sets from: list | add | test | remove.

```text
shapio environments list [--url <origin>] [--token <admin token>] [--workspace <key>]
shapio environments add --name <name> --upstream-url <origin> --upstream-workspace <key> [--upstream-token-env <VAR> | --upstream-token-ref <NAME>] [--allow-private-network] [--url <origin>] [--token <admin token>] [--workspace <key>]
  The upstream's read token (a token whose role holds only changes.export) is read from
  $SHAPIO_UPSTREAM_TOKEN, or the variable --upstream-token-env names, never from a flag. Or
  --upstream-token-ref SHAPIO_UPSTREAM_TOKEN_<NAME>: the pulling server reads it from its own variable
  of that name. The server operator binds it: SHAPIO_UPSTREAM_URL_<NAME> is the --upstream-url and
  SHAPIO_UPSTREAM_WORKSPACE_<NAME> the key of the workspace here that uses it (e.g.
  SHAPIO_UPSTREAM_TOKEN_STAGING, SHAPIO_UPSTREAM_URL_STAGING, and SHAPIO_UPSTREAM_WORKSPACE_STAGING).
shapio environments test <name> [--url <origin>] [--token <admin token>] [--workspace <key>]
shapio environments remove <name> [--url <origin>] [--token <admin token>] [--workspace <key>]
```

### shapio incoming

List the shipped change sets an environment offers to pull, newest first, marked when pulled.

```text
shapio incoming <environment> [--all] [--url <origin>] [--token <admin token>] [--workspace <key>]
```

### shapio pull

Pull a shipped change set from an environment into this workspace (prints the dry run first).

```text
shapio pull <environment> <change set ID or title> [--dry-run] [--overwrite <entry ID>[/<locale>] ...] [--use-upstream <content type API ID or ID> ...] [--ship [--allow-breaking] [--allow-destructive]] [--wait-timeout <s>] [--url <origin>] [--token <admin token>] [--workspace <key>]
  Exit codes: 0 done (or nothing to change here), 1 an error or a refusal, 2 conflicts (nothing pulled:
  conflicts, or already pulled; or the ship found this workspace changed since the pull).
```
