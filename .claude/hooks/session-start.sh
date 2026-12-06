#!/usr/bin/env bash
# Installs dependencies when a Claude Code session starts in the cloud.
# Local sessions are left alone: developers manage their own node_modules.
set -euo pipefail

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}"

# Hook stdout is added to the session context, so send npm's output to stderr.
npm ci --no-audit --no-fund --loglevel=error 1>&2
