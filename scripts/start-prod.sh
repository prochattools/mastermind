#!/usr/bin/env bash
set -euo pipefail

# Keep the historical command as a compatibility alias to the owned lifecycle.
# The lifecycle preflights configuration and stops only Mastermind-managed
# services; it must never kill arbitrary processes by port.
SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
exec bash "$SCRIPT_DIR/workbench-local-stack.sh" start
