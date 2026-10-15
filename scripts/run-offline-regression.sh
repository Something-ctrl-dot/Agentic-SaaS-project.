#!/usr/bin/env bash
#
# Phase 3.24: offline regression runner.
#
# Runs the deterministic, offline validation suites. Does NOT require
# Postgres, Temporal, Next.js, API keys, or any network access.
#
# This is the fast, hermetic companion to run-phase2-regression.sh,
# which exercises the durable-task pipeline and therefore requires live
# infrastructure.
#
# Run from anywhere:
#   bash scripts/run-offline-regression.sh
#   ./scripts/run-offline-regression.sh
#
# Exits 0 only if every stage passes. On first failure, prints the
# failing stage and exits 1.

set -u

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

echo "[offline] repo root: $REPO_ROOT"

run_stage() {
  local name="$1"
  local workdir="$2"
  shift 2
  echo
  echo "=========================================================="
  echo "STAGE: $name"
  echo "=========================================================="
  if ( cd "$workdir" && "$@" ); then
    echo "[PASS] $name"
    return 0
  else
    echo "[FAIL] $name"
    return 1
  fi
}

# ---- Stage 1: packages/ai typecheck ----------------------------------------
if ! run_stage "packages/ai typecheck" "$REPO_ROOT/packages/ai" npx tsc --noEmit; then
  echo "[offline] FAILED at stage: packages/ai typecheck"
  exit 1
fi

# ---- Stage 2: apps/worker typecheck ----------------------------------------
if ! run_stage "apps/worker typecheck" "$REPO_ROOT/apps/worker" npx tsc --noEmit; then
  echo "[offline] FAILED at stage: apps/worker typecheck"
  exit 1
fi

# ---- Stage 3: apps/web typecheck -------------------------------------------
if ! run_stage "apps/web typecheck" "$REPO_ROOT/apps/web" npx tsc --noEmit; then
  echo "[offline] FAILED at stage: apps/web typecheck"
  exit 1
fi

# ---- Stage 4: Phase 3.23 environment validation tests ----------------------
if ! run_stage "Phase 3.23 env validation tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-env-validation.ts; then
  echo "[offline] FAILED at stage: Phase 3.23 env validation tests"
  exit 1
fi

# ---- Stage 5: E2 evaluation contract tests ---------------------------------
if ! run_stage "E2 evaluation contract tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-evaluation-contracts.ts; then
  echo "[offline] FAILED at stage: E2 evaluation contract tests"
  exit 1
fi

# ---- Stage 6: E5 deterministic judge tests ---------------------------------
if ! run_stage "E5 deterministic judge tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-evaluation-judge.ts; then
  echo "[offline] FAILED at stage: E5 deterministic judge tests"
  exit 1
fi

if ! run_stage "E1 evaluation artifact serializer tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-evaluation-serializer.ts; then
  echo "[offline] FAILED at stage: E1 evaluation artifact serializer tests"
  exit 1
fi

if ! run_stage "E3 controlled fixture runner tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-evaluation-fixture-runner.ts; then
  echo "[offline] FAILED at stage: E3 controlled fixture runner tests"
  exit 1
fi

if ! run_stage "V2G5 evaluation comparator tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-evaluation-comparator.ts; then
  echo "[offline] FAILED at stage: V2G5 evaluation comparator tests"
  exit 1
fi

if ! run_stage "V2G8 E6 runtime precondition diagnostic tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-e6-diagnostics.ts; then
  echo "[offline] FAILED at stage: V2G8 E6 runtime precondition diagnostic tests"
  exit 1
fi

if ! run_stage "V2G13 E4 cleanup ordering regression tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-e4-cleanup-ordering.ts; then
  echo "[offline] FAILED at stage: V2G13 E4 cleanup ordering regression tests"
  exit 1
fi

if ! run_stage "V2G15 E4 polling window regression tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-e4-polling-window.ts; then
  echo "[offline] FAILED at stage: V2G15 E4 polling window regression tests"
  exit 1
fi

if ! run_stage "V2G17 E4 artifact capture regression tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-e4-artifact-capture.ts; then
  echo "[offline] FAILED at stage: V2G17 E4 artifact capture regression tests"
  exit 1
fi

if ! run_stage "V2G20 E4 error observability regression tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-e4-error-observability.ts; then
  echo "[offline] FAILED at stage: V2G20 E4 error observability regression tests"
  exit 1
fi

if ! run_stage "V2G21 E4 report-shape regression tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-e4-report-shape.ts; then
  echo "[offline] FAILED at stage: V2G21 E4 report-shape regression tests"
  exit 1
fi

if ! run_stage "V2G26 E4 timeout lifecycle regression tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-e4-timeout-lifecycle.ts; then
  echo "[offline] FAILED at stage: V2G26 E4 timeout lifecycle regression tests"
  exit 1
fi

if ! run_stage "V2G28 E4 timeout lifecycle fault-injection tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-e4-timeout-lifecycle-fault-injection.ts; then
  echo "[offline] FAILED at stage: V2G28 E4 timeout lifecycle fault-injection tests"
  exit 1
fi

# ---- Stage 7: SEARCH provider selector + adapter tests ---------------------
if ! run_stage "SEARCH provider tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-search-provider.ts; then
  echo "[offline] FAILED at stage: SEARCH provider tests"
  exit 1
fi

# ---- Stage 8: Extract claims tests -----------------------------------------
if ! run_stage "Extract claims tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-extract-claims.ts; then
  echo "[offline] FAILED at stage: Extract claims tests"
  exit 1
fi

# ---- Stage 9: Synthesize brief tests ---------------------------------------
if ! run_stage "Synthesize brief tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-synthesize-brief.ts; then
  echo "[offline] FAILED at stage: Synthesize brief tests"
  exit 1
fi

# ---- Stage 10: Verify brief tests ------------------------------------------
if ! run_stage "Verify brief tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-verify-brief.ts; then
  echo "[offline] FAILED at stage: Verify brief tests"
  exit 1
fi

# ---- Stage 11: Tool registry smoke tests -----------------------------------
if ! run_stage "Tool registry smoke tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-tool-registry.ts; then
  echo "[offline] FAILED at stage: Tool registry smoke tests"
  exit 1
fi

# ---- Stage 12: Research workflow helper tests ------------------------------
if ! run_stage "Research workflow helper tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-research-company-workflow.ts; then
  echo "[offline] FAILED at stage: Research workflow helper tests"
  exit 1
fi

# ---- Stage 13: Cost model and budget checks --------------------------------
if ! run_stage "Cost model and budget checks" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-cost-model.ts; then
  echo "[offline] FAILED at stage: Cost model and budget checks"
  exit 1
fi

# ---- Stage 14: Observability request-ID tests ------------------------------
if ! run_stage "Observability request-ID tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-observability-requestid.ts; then
  echo "[offline] FAILED at stage: Observability request-ID tests"
  exit 1
fi

# ---- Stage 15: Audit logical event key tests -------------------------------
if ! run_stage "Audit logical event key tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-audit-logical-key.ts; then
  echo "[offline] FAILED at stage: Audit logical event key tests"
  exit 1
fi

# ---- Stage 16: SSRF URL validation tests -----------------------------------
if ! run_stage "SSRF URL validation tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-ssrf-validation.ts; then
  echo "[offline] FAILED at stage: SSRF URL validation tests"
  exit 1
fi

# ---- Stage 17: Logger redaction tests --------------------------------------
if ! run_stage "Logger redaction tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-logger-redaction.ts; then
  echo "[offline] FAILED at stage: Logger redaction tests"
  exit 1
fi

# ---- Stage 18: CRM repository contract tests -------------------------------
if ! run_stage "CRM repository contract tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-crm-repositories.ts; then
  echo "[offline] FAILED at stage: CRM repository contract tests"
  exit 1
fi

# ---- Stage 19: Leo qualification tests -------------------------------------
if ! run_stage "Leo qualification tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-leo-qualification.ts; then
  echo "[offline] FAILED at stage: Leo qualification tests"
  exit 1
fi

# ---- Stage 20: Agent orchestration tests -----------------------------------
if ! run_stage "Agent orchestration tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-agent-orchestration.ts; then
  echo "[offline] FAILED at stage: Agent orchestration tests"
  exit 1
fi

# ---- Stage 21: Kai product-fit tests ---------------------------------------
if ! run_stage "Kai product-fit tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-kai-product-fit.ts; then
  echo "[offline] FAILED at stage: Kai product-fit tests"
  exit 1
fi

# ---- Stage 22: Maya outreach tests -----------------------------------------
if ! run_stage "Maya outreach tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-maya-outreach.ts; then
  echo "[offline] FAILED at stage: Maya outreach tests"
  exit 1
fi

# ---- Stage 23: Outreach approval tests -------------------------------------
if ! run_stage "Outreach approval tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-outreach-approval.ts; then
  echo "[offline] FAILED at stage: Outreach approval tests"
  exit 1
fi
# ---- Stage 24: Backup foundation tests -------------------------------------
if ! run_stage "Backup foundation tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-backup.ts; then
  echo "[offline] FAILED at stage: Backup foundation tests"
  exit 1
fi

# ---- Stage 25: Restore foundation tests ------------------------------------
if ! run_stage "Restore foundation tests" "$REPO_ROOT/apps/worker" npx ts-node --transpile-only src/scripts/test-restore.ts; then
  echo "[offline] FAILED at stage: Restore foundation tests"
  exit 1
fi


echo
echo "=========================================================="
echo "=== OFFLINE REGRESSION: ALL PASS ==="
echo "=========================================================="
exit 0
