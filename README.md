# Mastermind MCP Workbench

Mastermind connects an MCP client to the Git repositories you choose. Read
specific files, keep work separate in disposable candidates, make scoped edits
and commits, run offline builds, and inspect a preview without giving the
client unrestricted access to your computer.

**Version 4.0.0.** You keep the files, credentials, approvals, and
service on infrastructure you control. No repository is enrolled by default.
You bring your own endpoint and sign-in configuration; this package does not
connect to another operator's instance.

The packaged core workflow was rehearsed on two Apple silicon Macs: isolated
candidate creation, verified edit, scoped local commit, offline build, and a
self-contained Node preview with confirmed shutdown. Tool availability can vary
by client and workspace. A successful connection is not authorization for a
push or deployment.

- [Download 4.0.0](https://github.com/prochattools/mastermind/releases/tag/v4.0.0)
- [Installation and operator setup](docs/installation.md)
- [Onboarding for AI assistants](docs/AI-ONBOARDING.md)
- [4.0.0 release notes and Custom GPT migration](docs/RELEASE-NOTES-4.0.0.md)

For the editable source and rebuild instructions, see [Building the bundles](source/README.md).
