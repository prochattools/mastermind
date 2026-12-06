# Build the bundled modules
The editable Workbench runtime and launcher are in the distribution root and
`plugins/mastermind-office` and `plugins/mastermind-mcp`. They run as JavaScript
without a compile step. This directory contains the sources for the two
bundled TypeScript runners and the transport entry point.

With the tested Node 22 runtime and npm, run the following from this directory
in a disposable working copy:

    npm ci --ignore-scripts
    npm run build

Builds write to `source/output/`. The scripts do not install a server, change
the distributed bundle, or access an operator's repositories. The distribution
also includes the verbatim semver runtime and its license. Module path comments
in a locally built bundle may differ due to dependency layout; verify a
downloaded release against its published checksum rather than a local rebuild.
See the [component notices](../THIRD-PARTY-NOTICES.md).
