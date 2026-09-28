# Mastermind Local public scope

Mastermind Local is the self-hosted, local-first product surface. Mastermind
is the current product identity; Workbench and BuildFlow are compatibility
identifiers only.

The Action API origin is configured per installation with
`PUBLIC_ACTION_ORIGIN`. The checked-in schema uses a reserved placeholder;
public users must import the live schema from an HTTPS origin they control.

## Included

- owner-local CLI, dashboard, API, and relay surfaces
- user-owned repositories, folders, and knowledge sources
- source registration, indexing, search, and health diagnostics
- explicit source locking for Custom GPT Actions
- bounded reads, guarded writes, commands, validation, and Git commits
- durable Quick Mode and Goal Mode state
- public OpenAPI schema and Custom GPT Action instructions
- local handoff, activity, and evidence projections
- public verification scripts and contribution workflow

## Excluded

The public snapshot does not include private operational plans, internal
release controls, non-public infrastructure, or product planning that is not
required to run or contribute to Mastermind Local. The staging-only remote
Plugin/App OAuth transport is not part of this release.
