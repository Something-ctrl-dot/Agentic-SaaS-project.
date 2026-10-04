#!/usr/bin/env bash
# V2-G.4 — E4: manual live quality harness wrapper.
#
# Runs the E4 live evaluation harness. NOT part of the offline regression.
#
# Prerequisites (all must be reachable):
#   - Postgres (DATABASE_URL_SUPERUSER)
#   - Temporal server (worker + dispatcher running)
#   - Next.js dev server (NEXT_URL, default http://localhost:3000)
#   - One search provider (searxng or brave)
#   - One LLM provider (ollama or openai)
#
# Exit codes:
#   0 — every case executed and either passed hard contracts or failed them
#       (quality failures are informational only)
#   1 — at least one case could not execute (infrastructure failure)
#
# This script is intentionally NOT referenced by run-offline-regression.sh.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT/apps/worker"

echo "[live-eval] repo root: $REPO_ROOT"
echo "[live-eval] running E4 live quality harness"
echo "[live-eval] informational only: quality failures do NOT fail this script"
echo ""

npx ts-node --transpile-only src/scripts/test-research-evaluation.ts
