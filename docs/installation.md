# Install Mastermind MCP Workbench 4.0.0

Use the [4.0.0 release archive and SHA-256 checksum](https://github.com/prochattools/mastermind/releases/tag/v4.0.0). Do not substitute another operator’s service URL.

## Requirements

- macOS on Apple silicon and Git. The candidate workflow uses macOS sandboxing.
- A compatible Node/npm installation. The tested rehearsal used a
  self-contained Node 22.23.5 runtime with npm; the preview requires system-only
  dynamic libraries. Select the exact runtime before building a preview.
- For ChatGPT web, an HTTPS endpoint you control with Cloudflare Access managed
  OAuth. The origin listens only on loopback. Arrange TLS, tunnelling,
  protected-resource metadata, and the client's exact callback on your own
  account before exposing the route.

## Configure and run

1. Extract the verified distribution into an application directory you own.
2. Create two non-overlapping directories below your real home: an explicitly
   chosen repository root and a private state directory (mode 0700). Keep
   them separate from the application and configuration. Do not choose your
   whole home. Start with one disposable repository.
3. Copy the [example](workspace-config.example.json) to a private input file
   and replace every placeholder. Supply the absolute directories, your full
   HTTPS MCP resource URL, your own Cloudflare Access team issuer, its
   application audience, and the exact lowercase email allowed to sign in.
   Do not add a credential, token, or API key. Keep the final configuration
   outside the repository and state directories.
4. From the extracted application directory, create the private configuration
   once, then start the origin. Change the sample configuration and port if
   needed; route only the port you choose.

       node launch-operator.mjs setup "$HOME/mastermind-operator.json" < "$HOME/mastermind-operator-input.json"
       node launch-operator.mjs serve "$HOME/mastermind-operator.json" 3155

5. Configure the chosen MCP client against your HTTPS endpoint and complete
   consent in its browser. Verify server version, a successful status call,
   and no active source before enrolling the disposable repo. Confirm an
   out-of-scope repo is refused. Rehearse a guarded edit, scoped commit and
   preview before using real repositories.

### What to replace

| Field | Your value |
| --- | --- |
| `schemaVersion` | Leave as `1`. |
| `repositoryRoot` | Absolute path under your macOS home; start with a directory containing only a disposable Git repository. |
| `stateDirectory` | A separate absolute directory under your home, owned by you and mode `0700`. Do not put it inside the repository root or vice versa. |
| `resourceUrl` | The full HTTPS URL you control, ending in `/mcp`. Replace the `.invalid` example. |
| `auth.issuer` | Your Cloudflare Access team origin, without a path. |
| `auth.audience` | The 64-character lowercase hex application audience shown for your Access app. |
| `auth.ownerEmail` | The exact lowercase sign-in address you approved in that Access app. |
| Loopback port (command argument) | Choose an unused port from `1024` to `65535` and route only that port. The origin binds to `127.0.0.1`. |

Use `umask 077` when creating the private input JSON. Setup **creates** the
output at mode `0600` and refuses to overwrite an existing file. Never commit
either configuration file or copy configuration from another installation.
The example neither registers repositories nor configures a knowledge base.
No public server, shared credentials, or preset permission is supplied.

The optional preview object accepts root, githubOrigin and maintenanceVariable.
Leave it out unless you need the exact repository's sealed public-site preview.
The value is fixed to 0 for one validated maintenance-mode variable. No
arbitrary environment variables or credentials are passed through this setting.

## Roll back

Stop the new process and remove only its client entry or route. Restore the
last-known-good distribution and compatible private state backup together,
then recheck version, source scope, and a known read. Do not blindly downgrade
a shared state directory or replace unrelated OAuth connections.
