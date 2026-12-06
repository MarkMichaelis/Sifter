#!/usr/bin/env bash
# Installs dependencies when a Claude Code session starts in the cloud.
# Local sessions are left alone: developers manage their own node_modules.
set -euo pipefail

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}"

# Hook stdout is added to the session context, so send npm's output to stderr
# and print only a one-line note when the install fails.
if ! npm ci --no-audit --no-fund --loglevel=error 1>&2; then
  echo "SessionStart: npm ci failed; run 'npm ci' before typecheck or tests."
fi
