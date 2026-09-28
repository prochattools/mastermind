# Install and configure Mastermind

This guide installs the source-distributed, owner-local runtime. It does not
deploy a hosted service or create an HTTPS tunnel for you.

## Prerequisites

- Node.js 20.20.2 or newer in the 20.x line. The MCP workspace package
  declares `>=20.20.2 <21`.
- pnpm 10.33.0, pinned by the root `packageManager` field and validated with
  the committed lockfile.
- Git.
- Docker Engine and Docker Compose for the full local relay stack.
- OpenSSL for generating local random credentials.
- A repository or folder you own and intend to authorize.
- For ChatGPT-hosted Actions, an HTTPS origin that ChatGPT can reach.

## Clone, install, and build

```bash
git clone https://github.com/prochattools/mastermind.git
cd mastermind
npm install --global pnpm@10.33.0
pnpm install --frozen-lockfile
pnpm build
pnpm type-check
```

The public lockfile is committed. Keep `--frozen-lockfile` so dependency
installation fails instead of silently changing it.

## Register the repository

The CLI stores its source configuration under `~/.mastermind` by default.
Initialize it, then register only the exact folder you want Mastermind to use:

```bash
node packages/cli/dist/bin/workbench.js init
node packages/cli/dist/bin/workbench.js connect /path/to/repository
```

The initial indexing step can take time on a large repository. Check the
selected source and its status before asking an AI client to make changes.

## Configure local credentials

Create a random Action Token using a password manager or `openssl rand -hex 32`.
Keep it private; you will enter the same value in the Custom GPT bearer-auth
settings. Store it in the owner configuration file with restrictive
permissions. The following Bash prompt does not echo the value:

```bash
install -d -m 700 "$HOME/.config/mastermind"
read -r -s -p "Mastermind Action Token: " ACTION_TOKEN
printf '\n'
(umask 077; printf 'MASTERMIND_ACTION_TOKEN=%s\n' "$ACTION_TOKEN" > "$HOME/.config/mastermind/runtime.env")
unset ACTION_TOKEN
chmod 600 "$HOME/.config/mastermind/runtime.env"
```

Mastermind rejects a token file that is a symlink, owned by another user, or
accessible to group/other users.

The relay reads a separate owner-local environment file. Generate distinct
random admin and proxy tokens; do not reuse the Action Token:

```bash
mkdir -p packages/bridge
chmod 700 packages/bridge
(umask 077; printf 'RELAY_ADMIN_TOKEN=%s\nRELAY_PROXY_TOKEN=%s\nRELAY_ENABLE_DEFAULT_TOKENS=false\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > packages/bridge/.env.relay)
chmod 600 packages/bridge/.env.relay
```

`packages/bridge/.env.relay` is ignored by Git. Keep both local credential
files backed up only in an approved password manager or secure owner backup;
never add them to a commit.

## Start and verify

`pnpm local:start` uses the managed local lifecycle. It builds runtime
packages, checks owner configuration, and manages the local agent, relay, and
web services on ports 3052, 3053, and 3054. The relay is bound to loopback.
Do not run it if another Mastermind instance using those services should remain
running.

```bash
pnpm local:start
pnpm local:verify
curl -fsS http://127.0.0.1:3054/api/unified-health
curl -fsS http://127.0.0.1:3054/api/openapi
```

The unified health endpoint returns HTTP 200 only when the agent, relay, and
web API are all reachable. The OpenAPI endpoint is a separate schema check.
Stop the managed local stack with:

```bash
pnpm local:stop
```

The historical `pnpm start:prod` command is retained as a compatibility alias
for the same managed lifecycle. It does not kill arbitrary processes by port.
This is an owner-local deployment, not a hosted production installer.

## Connect a Custom GPT

The public hosted ChatGPT integration in this release is Custom GPT Actions.
The five-operation schema is served at `/api/openapi`; the static copy is
`docs/openapi.chatgpt.json`.

1. Publish the runtime behind a TLS-terminating HTTPS reverse proxy or a
   trusted tunnel configured by you. Keep the Action API authenticated.
2. Set `PUBLIC_ACTION_ORIGIN=https://your-domain.example` for the web service.
   Use only the origin: no path, query, or fragment. HTTPS is required outside
   loopback.
3. Rebuild/restart the web service through the managed lifecycle, then verify
   that `/api/openapi` advertises your configured origin.
4. Import `https://your-domain.example/api/openapi` in the Custom GPT Action
   editor and configure bearer authentication with your Action Token.
5. Use `docs/CUSTOM_GPT_INSTRUCTIONS.md`. Verify status and one bounded read
   before attempting a guarded write.

The checked-in schema uses `https://your-mastermind-domain.example` as a
placeholder. Replace it with your own reachable HTTPS origin; never point a
hosted Action at a private localhost address.

This release does not contain the staging Lab remote Plugin/App OAuth
transport. ChatGPT plan, workspace, and account permissions can limit whether
Custom GPT Actions are available; repository software cannot grant those
platform features.

## Upgrade

Back up the repository and owner configuration first. Review the release notes
and migration guidance for the target version, fetch the desired public tag,
and update with a fast-forward-only operation. Reinstall dependencies with
`pnpm install --frozen-lockfile`, run `pnpm build` and `pnpm type-check`,
then use `pnpm local:start` and `pnpm local:verify`. Do not overwrite local
changes or configuration as part of an upgrade.

## Stop and uninstall

Stop only Mastermind-managed services with `pnpm local:stop`. Back up any
repositories, evidence, and relay data you want to retain before removing
files. Relay state is stored in the Compose-managed volume; `local:stop`
does not delete that volume. Remove it only after identifying the exact volume
and confirming the backup. Remove the source checkout only after preserving
your own changes.

## Common setup failures

- **Unsupported Node version:** use Node 20.20.2 or later within Node 20.x;
  Node 21+ is outside the declared MCP engine range.
- **Frozen install reports a lockfile mismatch:** use the repository's pnpm
  workspace lockfile and do not regenerate it with another package manager.
- **Action token rejected:** check that the file contains one canonical
  `MASTERMIND_ACTION_TOKEN` assignment and has mode `0600`.
- **Relay configuration missing:** create `packages/bridge/.env.relay` as
  above, or point `RELAY_ENV_FILE` at an equivalent protected file.
- **Port already occupied:** inspect the existing process and use the
  Mastermind lifecycle commands for the instance that owns it. Do not kill an
  arbitrary process to free a port.
- **OpenAPI advertises the wrong host:** configure
  `PUBLIC_ACTION_ORIGIN` with the public HTTPS origin, restart the web
  service, and re-fetch `/api/openapi`.
- **ChatGPT cannot connect:** confirm external HTTPS reachability, TLS,
  bearer-token configuration, and that the schema server URL matches the
  reachable origin exactly.
