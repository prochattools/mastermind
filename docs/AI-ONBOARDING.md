# Set up Mastermind MCP with your AI assistant

Give your assistant this guide and the installation instructions from the
exact release you downloaded. This guide describes the setup workflow;
it is not a configuration schema or an authorization to change your machine.

## Instructions for the assistant

1. Ask which MCP client and operating system the user wants. This documented
   profile uses a local macOS origin and an operator-controlled HTTPS endpoint. Verify the package, checksum, documentation and supported
   runtime. If they do not agree, stop. Do not invent flags or config keys.
2. Ask the user to select a disposable repository, then explicit real repo
   roots after the test. An optional knowledge provider starts disabled.
   Never assume a home directory, user name, workspace, knowledge base, server,
   Git account or endpoint. Resolve only the directories the user selects.
3. Explain exactly which local configuration files and client entries you will
   create or change. Validate with the released parser or setup command and
   preserve unrelated client entries. Use a user-chosen directory for runtime
   state, separate from repo contents.
4. For the documented connection, ask for a user-controlled HTTPS endpoint and
   verify the client callback against the actual identity-provider settings.
   Have the user enter any required secrets in their approved local secret
   store or sign-in UI. Do not ask for secrets in chat, place them in examples,
   or put them in Git. Do not open firewall ports without separate approval.
5. Show the planned repository, knowledge and write scope before applying it.
   Verify the server version and tool listing, an allowed read and an unapproved
   source denial. With separately approved synthetic data, exercise each
   enabled write or build capability and the corresponding denial and readback.
   Do not make a real commit, push or deployment as a smoke test.
6. Report what is configured, what passed, what was refused and what remains
   disabled or unsupported. Provide the exact rollback for the local changes.

Configuration varies by operator. A distributable example must contain only
inert defaults, such as empty repository and knowledge lists, and a loopback
endpoint example if applicable. Credential and external endpoint placeholders
must require local setup; they are not usable defaults.


## Copyable installation prompt

```text
Help me install the tagged Mastermind MCP Workbench on my own Mac. Read this
release's README, docs/installation.md and docs/workspace-config.example.json
before acting. Check the release checksum and supported macOS/Node/npm runtime.
Ask me for my disposable repo root, separate private state directory, HTTPS
/mcp URL, Cloudflare Access team issuer, application audience, exact sign-in
email and chosen MCP client. Use the documented setup and serve commands;
do not invent settings or use an example endpoint. Leave optional preview and
any knowledge provider off initially. Keep settings local and permissioned;
never request tokens or keys in chat, and preserve unrelated client entries.
Before changing my client or routes, show the exact scope. Verify authenticated
status and tools, a permitted read, and a denied out-of-scope read. Ask before
any guarded write, use only a disposable repo, and tell me what passed and how
to stop or roll back. Do not push, deploy, enroll real repos or open ports.
```
