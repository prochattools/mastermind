# Mastermind architecture

Mastermind separates AI reasoning, local execution, and repository state.

```text
AI reasoning client
  -> authenticated five-operation API / Custom GPT Actions
  -> local Mastermind runtime
      -> exact authorized source
      -> bounded context and reads
      -> guarded file changes
      -> validation and evidence
      -> explicit Git operations
  -> owner-controlled repository
```

The reasoning client decides what work to attempt. Mastermind enforces the
source boundary, path and command policy, budgets, confirmation requirements,
and evidence returned by the runtime.

## Public Action layer

The public OpenAPI schema exposes exactly five operations:

- `getMastermindStatus` — health, source discovery, and active/resumable work.
- `readMastermindContext` — bounded files, ranges, symbols, search, or
  task-context evidence.
- `applyMastermindFileChange` — guarded changes and durable Goal Mode start,
  continuation, or control.
- `commitMastermindChanges` — explicit Git commits over approved paths.
- `runMastermindCommand` — bounded repository commands and validation
  evidence.

Requests use bearer authentication, an exact enabled source ID, bounded
payloads, and action deadlines. The OpenAPI server origin is configured by
`PUBLIC_ACTION_ORIGIN`; without it the schema route uses the request origin.
Remote clients still need a reachable HTTPS endpoint.

## Quick Mode and Goal Mode

Quick Mode is optimized for focused reads and changes. It uses the same guarded
execution and validation services as longer work.

Goal Mode persists a bounded objective, roadmap, constraints, tasks, execution
state, validation results, and recovery information. A run can continue or
resume after interruption. An interrupted run does not become complete merely
because a request or process ended; terminal status follows the actual goal
completion conditions.

Git actions are explicit and scoped. Existing unrelated changes are not
silently staged. Push authority is separate from commit authority, and force
push is not enabled by default.

## Sources, context, and freshness

A source is a user-owned repository or folder with a stable identity and
configuration. Remote work must name an exact enabled source; dashboard
selection is not remote authorization.

Reads and context results are bounded. Cached indexes can help find likely
files, but the exact source content and Git state must be checked before
mutation.

Automatic repository, linked-worktree, and feature-branch freshness/discovery
is not implemented in this release. Recheck the selected source and current
revision before relying on cached context. The full automatic
repository/worktree freshness design remains a roadmap item.

## Local runtime and transports

The public source release includes the owner-local agent, dashboard/API, relay,
CLI, and existing local MCP components. The documented hosted ChatGPT
integration is the legacy five-operation Custom GPT Actions API. The
staging-only remote Plugin/App OAuth transport is not included.

The managed local stack uses agent port 3052, relay port 3053, and web port
3054. The relay is published to loopback only. The local lifecycle commands
build, preflight, start, verify, and stop the Mastermind-owned services.

## Deferred capabilities

- Automatic repository, worktree, and feature-branch freshness.
- Optional Jev acceleration.
- Remote Plugin/App distribution and OAuth.
- Dirty-target compare-and-swap/reconciliation.
