# Troubleshoot Mastermind

Use the smallest read-only check that answers the current question. Reconcile
persisted state before repeating a mutation or long-running request.

## Local stack does not start

1. Confirm Node is in the supported 20.x range and dependencies were installed
   with the committed pnpm lockfile.
2. Run `pnpm local:status` and inspect which service failed.
3. Confirm ports 3052, 3053, and 3054 are free for this Mastermind instance.
4. Confirm the owner Action Token file is present and mode `0600`.
5. Confirm Docker Compose can read the protected relay environment file.

Do not kill an arbitrary process to free a port. Use the lifecycle command for
the instance that owns it.

## Custom GPT cannot connect

1. Confirm the HTTPS origin is reachable from outside the owner machine.
2. Confirm the reverse proxy/tunnel points to the local Action API and keeps
   bearer authentication enabled.
3. Set `PUBLIC_ACTION_ORIGIN` to the exact public HTTPS origin (no path,
   query, or fragment), then restart the web service.
4. Fetch `/api/openapi` again and verify its server URL matches that origin.
5. Re-import the current schema and configure the owner Action Token as bearer
   authentication.

The committed OpenAPI file uses a placeholder. It is not a production endpoint.
Hosted ChatGPT Actions cannot reach a private localhost address. Platform or
account restrictions may also make Actions unavailable.

## No authorized source is available

Register an owner-controlled folder with the CLI, then inspect status and
source health. Remote requests must use the exact enabled source ID. Do not use
`default`, `workspace`, `current`, or `repo` as a substitute.

## Context is stale or too broad

Narrow the read to one exact source and a path, range, symbol, or specific
search pattern. Cached navigation data can be stale. Automatic discovery and
freshness for every repository/worktree/branch change is not implemented;
recheck current file and Git state before relying on it for a mutation.

## A write is refused

Read the policy reason. Common causes include a protected path, an unconfirmed
consequential change, a stale source head, a patch that no longer matches, or
a request outside the authorized goal. Use `dryRun` for an unfamiliar write.
Do not bypass policy with a broader command.

## A validation result is missing

Use the returned validation job ID or result reference with
`runMastermindCommand` status. Request a bounded output page using the
continuation cursor when more evidence exists. Do not submit a duplicate job
only because the initial response was lost.
