#!/usr/bin/env bash
# V2-G.4 — E4: manual live quality harness wrapper.
# V2-G.21 — adds E6 runtime precondition preflight before E4.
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
#   1 — infrastructure failure: E6 precondition not READY, or E4 reported
#       that at least one case could not be executed
#
# This script is intentionally NOT referenced by run-offline-regression.sh.
#
# Env vars honored and passed through to E4:
#   E4_CASES           comma-separated live case IDs (e.g. "live-stripe")
#   E4_REPORT_PATH     path for the JSON report (default: apps/worker/e4-report-<ISO>.json)
#   NEXT_URL           Next.js base URL (default http://localhost:3000)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT/apps/worker"

echo "[live-eval] repo root: $REPO_ROOT"
echo "[live-eval] running E6 runtime precondition diagnostic first"
echo ""

# V2-G.21: preflight via the existing E6 diagnostic. If E6 is BLOCKED or
# exits non-zero, abort BEFORE E4. No E4 execution in that case.
set +e
e6_output=$(npx ts-node --transpile-only src/scripts/test-e6-runtime-precondition.ts 2>&1)
e6_rc=$?
set -e

printf '%s\n' "$e6_output"

if [ "$e6_rc" -ne 0 ] || printf '%s\n' "$e6_output" | grep -qi 'BLOCKED'; then
  echo ""
  echo "[live-eval] E6 BLOCKED — aborting before E4"
  exit 1
fi

echo ""
echo "[live-eval] E6 READY — proceeding to E4"
echo "[live-eval] running E4 live quality harness"
echo "[live-eval] informational only: quality failures do NOT fail this script"
if [ -n "${E4_CASES:-}" ]; then
  echo "[live-eval] E4_CASES=${E4_CASES}"
fi
if [ -n "${E4_REPORT_PATH:-}" ]; then
  echo "[live-eval] E4_REPORT_PATH=${E4_REPORT_PATH}"
fi
echo ""

npx ts-node --transpile-only src/scripts/test-research-evaluation.ts
