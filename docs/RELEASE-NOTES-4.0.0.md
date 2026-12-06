# Mastermind MCP 4.0.0

Mastermind 4.0.0 is the first public release of the self-hosted MCP Workbench.

## From Custom GPT to MCP

Mastermind is moving from a Custom GPT with GPT Actions to a self-hosted MCP
server that you connect to a compatible client. OpenAI has scheduled Custom GPT
retirement for December 11, 2026 for most workspaces. Check the
[official retirement and migration FAQ](https://help.openai.com/en/articles/20001519-custom-gpt-retirement-and-migration-faq)
for any workspace-specific dates. The legacy Custom GPT integration remains
available for reference in [Git history and tags](https://github.com/prochattools/mastermind/tags);
it is not the supported setup for this release.

This is a breaking migration, not an in-place update. Install the MCP server,
configure your own repositories and connect your
client using the [installation guide](installation.md). Your old GPT Actions
configuration is not reused.

## Supported setup

The tested setup is Apple silicon macOS with Node.js 22, your own HTTPS endpoint,
and Cloudflare Access for sign-in. Start with a disposable repository. No
repository, knowledge base, server address, credential, or approval is supplied
by default. See the [installation guide](installation.md) and [AI setup
prompt](AI-ONBOARDING.md).

## What changed

- Configure your own repository boundary, private state and HTTPS sign-in.
  There are no pre-enrolled repositories or credentials in the package.
- Keep edits and build work separate in an isolated candidate. Exact file
  readback and scoped Git commits help verify what changed.
- Run an offline build and inspect the candidate with a bounded preview.
  Stop the preview explicitly when done.
- The optional public-site preview binds to an explicitly configured parent
  repository and matching GitHub origin instead of a built-in project.

The core steps above were tested on disposable repositories. This evidence
does not qualify real remote pushes, configured deployments, or every
framework preview. The [installation guide](installation.md) documents the
tested setup and rollback.

The installable archive, checksum and source archives are on the [GitHub release page](https://github.com/prochattools/mastermind/releases/tag/v4.0.0).
