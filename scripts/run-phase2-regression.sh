#!/usr/bin/env bash
#
# Phase 2 regression runner.
#
# Topology per test:
#
#   Phase A — full worker running (dispatcher loop active):
#     test-tasks-post, test-tasks-get, test-tasks-http,
#     verify-tenant-isolation, verify-user-context-rls,
#     test-dispatcher, test-dispatcher-races,
#     test-cancellation-reconciler
#
#   Phase B — worker stopped:
#     test-tasks-cancel
#     T2 asserts "cancel before dispatch". That path is only
#     deterministic when the dispatcher cannot claim the outbox
#     row between the test's QUEUED transition and the HTTP
#     cancel. Running with the worker stopped gives that
#     topology without touching any assertion.
#
#   Phase C — worker-only (no dispatcher):
#     test-step33
#
# Prerequisites:
#   - Postgres reachable; .env has POSTGRES_USER, POSTGRES_PASSWORD,
#     POSTGRES_DB
#   - Temporal reachable at TEMPORAL_ADDRESS (default localhost:7233)
#   - next dev can be started on :3000
#
# Test-only artifact. Never imported by production code.
# Exits 0 on all pass, 1 on any failure. Kills its own children
# on exit.

set -u
cd "$(dirname "$0")/.."
REPO_ROOT="$(pwd)"
echo "[run-phase2] repo root: $REPO_ROOT"

# --------------------------------------------------------------
# Environment
# --------------------------------------------------------------

set -a
[ -f .env ] && . ./.env
[ -f .env.local ] && . ./.env.local
set +a

if [ -z "${DATABASE_URL_SUPERUSER:-}" ]; then
  if [ -z "${POSTGRES_USER:-}" ] || [ -z "${POSTGRES_PASSWORD:-}" ] || [ -z "${POSTGRES_DB:-}" ]; then
    echo "[run-phase2] FATAL: DATABASE_URL_SUPERUSER not set and POSTGRES_USER/POSTGRES_PASSWORD/POSTGRES_DB missing from .env"
    exit 1
  fi
  export DATABASE_URL_SUPERUSER="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@localhost:5432/${POSTGRES_DB}"
  echo "[run-phase2] constructed DATABASE_URL_SUPERUSER from POSTGRES_*"
else
  echo "[run-phase2] DATABASE_URL_SUPERUSER already set"
fi

# --------------------------------------------------------------
# Process control
# --------------------------------------------------------------

NEXT_PID=""
WORKER_PID=""

kill_worker() {
  if [ -n "$WORKER_PID" ] && kill -0 "$WORKER_PID" 2>/dev/null; then
    kill -TERM "$WORKER_PID" 2>/dev/null || true
    sleep 2
    kill -9 "$WORKER_PID" 2>/dev/null || true
  fi
  pkill -f 'ts-node.*worker\.ts' 2>/dev/null || true
  pkill -f 'ts-node.*worker-only\.ts' 2>/dev/null || true
  WORKER_PID=""
}

kill_next() {
  if [ -n "$NEXT_PID" ] && kill -0 "$NEXT_PID" 2>/dev/null; then
    kill -TERM "$NEXT_PID" 2>/dev/null || true
    sleep 2
    kill -9 "$NEXT_PID" 2>/dev/null || true
  fi
  pkill -f 'next dev' 2>/dev/null || true
  pkill -f 'next-server' 2>/dev/null || true
  NEXT_PID=""
}

cleanup_all() {
  kill_worker
  kill_next
  rm -f /tmp/run-phase2-next.log /tmp/run-phase2-worker.log
}
trap cleanup_all EXIT INT TERM

# --------------------------------------------------------------
# Service bootstrap
# --------------------------------------------------------------

start_next() {
  kill_next
  sleep 2
  cd "$REPO_ROOT/apps/web"
  nohup npx next dev -p 3000 > /tmp/run-phase2-next.log 2>&1 &
  NEXT_PID=$!
  cd "$REPO_ROOT"
  for i in $(seq 1 45); do
    c=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:3000/api/health 2>/dev/null || echo "000")
    [ "$c" = "200" ] && { echo "[run-phase2] next dev ready"; return 0; }
    sleep 1
  done
  echo "[run-phase2] FATAL: next dev did not become ready"
  tail -20 /tmp/run-phase2-next.log
  return 1
}

start_full_worker() {
  kill_worker
  sleep 2
  cd "$REPO_ROOT/apps/worker"
  nohup npx ts-node --transpile-only src/worker.ts > /tmp/run-phase2-worker.log 2>&1 &
  WORKER_PID=$!
  cd "$REPO_ROOT"
  for i in $(seq 1 25); do
    grep -q 'Worker ready' /tmp/run-phase2-worker.log 2>/dev/null && { echo "[run-phase2] full worker ready"; return 0; }
    kill -0 "$WORKER_PID" 2>/dev/null || break
    sleep 1
  done
  echo "[run-phase2] FATAL: full worker did not become ready"
  tail -20 /tmp/run-phase2-worker.log
  return 1
}

start_worker_only() {
  kill_worker
  sleep 2
  cd "$REPO_ROOT/apps/worker"
  nohup npx ts-node --transpile-only src/scripts/worker-only.ts > /tmp/run-phase2-worker.log 2>&1 &
  WORKER_PID=$!
  cd "$REPO_ROOT"
  for i in $(seq 1 25); do
    grep -q 'Worker-only ready' /tmp/run-phase2-worker.log 2>/dev/null && { echo "[run-phase2] worker-only ready"; return 0; }
    kill -0 "$WORKER_PID" 2>/dev/null || break
    sleep 1
  done
  echo "[run-phase2] FATAL: worker-only did not become ready"
  tail -20 /tmp/run-phase2-worker.log
  return 1
}

# --------------------------------------------------------------
# Test invocation
# --------------------------------------------------------------

FAIL=0

run_one() {
  local name="$1"
  echo
  echo "=========================================================="
  echo "RUN: $name"
  echo "=========================================================="
  if ( cd "$REPO_ROOT/apps/worker" && npx ts-node --transpile-only "src/scripts/$name.ts" ); then
    echo "PASS: $name"
  else
    echo "FAIL: $name"
    FAIL=1
  fi
}

# --------------------------------------------------------------
# Main
# --------------------------------------------------------------

echo "[run-phase2] starting"

if ! start_next; then
  exit 1
fi

echo
echo "########## PHASE A — full worker ##########"
if ! start_full_worker; then
  exit 1
fi
run_one test-tasks-post
run_one test-tasks-get
run_one test-tasks-http
run_one verify-tenant-isolation
run_one verify-user-context-rls
run_one test-dispatcher
run_one test-dispatcher-races
run_one test-cancellation-reconciler

echo
echo "########## PHASE B — worker stopped ##########"
echo "[run-phase2] stopping worker before test-tasks-cancel"
kill_worker
run_one test-tasks-cancel

echo
echo "########## PHASE C — worker-only ##########"
if ! start_worker_only; then
  exit 1
fi
run_one test-step33

echo
echo "########## cleanup ##########"
kill_worker
kill_next

if [ "$FAIL" = "0" ]; then
  echo "=== PHASE 2 REGRESSION: ALL PASS ==="
  exit 0
else
  echo "=== PHASE 2 REGRESSION: FAILURES DETECTED ==="
  exit 1
fi
