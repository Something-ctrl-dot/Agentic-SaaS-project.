#!/usr/bin/env bash
# D19 Phase 36.2 - collision-race regression test for
# scripts/recovery-drill-v2h47i.sh.
#
# Exercises:
#   1. A foreign container with the drill's expected name exists.
#   2. The drill's docker run fails because the name is occupied.
#   3. The drill's failure cleanup runs.
#
# Asserts:
#   * No docker stop/rm is attempted against the foreign container.
#   * The drill exits nonzero.
#   * The harness detects a known-unsafe variant (discrimination proof).
#
# Uses a fake `docker` on PATH. No real Docker resource is touched.

set -euo pipefail

SCRIPT="${1:-scripts/recovery-drill-v2h47i.sh}"
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

[ -f "$SCRIPT" ] || { echo "missing script: $SCRIPT" >&2; exit 1; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/v2h47i-collision-test-XXXXXX")"
cleanup_work() { rm -rf "$WORK"; }
trap cleanup_work EXIT INT TERM

FAIL=0
pass() { printf 'PASS: %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; FAIL=1; }

BIN="$WORK/bin"
mkdir -p "$BIN"

install_fake_docker() {
  local log=$1
  cat > "$BIN/docker" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
sub="${1:-}"; shift || true
case "$sub" in
  image)   exit 0 ;;
  ps)      exit 0 ;;
  run)     echo "fake-docker: simulated name conflict" >&2; exit 125 ;;
  inspect) exit 1 ;;
  stop|rm) echo "MUTATION: $*" >> "$FAKE_DOCKER_LOG"; exit 0 ;;
  *)       exit 0 ;;
esac
FAKE
  chmod +x "$BIN/docker"

  cat > "$BIN/lsof" <<'LSOF'
#!/usr/bin/env bash
exit 1
LSOF
  chmod +x "$BIN/lsof"

  : > "$log"
}

# ---- Test 1: real script ----
echo "=== Test 1: $SCRIPT under simulated collision race ==="
LOG1="$WORK/docker1.log"
install_fake_docker "$LOG1"

set +e
PATH="$BIN:$PATH" \
FAKE_DOCKER_LOG="$LOG1" \
SRC_PORT=45991 TGT_PORT=45992 \
DRILL_ALLOW_DESTRUCTIVE=1 \
  bash "$SCRIPT" > "$WORK/stdout1.log" 2> "$WORK/stderr1.log"
RC1=$?
set -e

if [ "$RC1" -ne 0 ]; then
  pass "drill exited nonzero under collision (rc=$RC1)"
else
  fail "drill exited 0 under collision (expected nonzero)"
fi

if grep -q '^MUTATION:' "$LOG1"; then
  fail "cleanup attempted a mutation after collision:"
  grep '^MUTATION:' "$LOG1" >&2 || true
else
  pass "cleanup performed no docker stop/rm after collision"
fi

if grep -qE 'docker run failed|simulated name conflict' \
    "$WORK/stdout1.log" "$WORK/stderr1.log" 2>/dev/null; then
  pass "collision path was exercised"
else
  fail "test did not reach the collision path (preflight may have aborted early)"
fi

# ---- Test 2: discrimination proof ----
echo "=== Test 2: harness detects a known-unsafe variant ==="
UNSAFE="$WORK/unsafe-drill.sh"
cat > "$UNSAFE" <<'UNSAFE_EOF'
#!/usr/bin/env bash
# Intentionally unsafe: ownership marked by name before creation, cleanup
# removes by name without label verification. Used only to prove the
# harness detects unsafe behavior.
set -euo pipefail
NAME="v2h47i-drill-src"
CREATED_CONTAINERS=("$NAME")
cleanup() {
  for c in "${CREATED_CONTAINERS[@]}"; do
    docker stop "$c" >/dev/null 2>&1 || true
    docker rm   "$c" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT
docker run -d --name "$NAME" pgvector/pgvector:pg16
UNSAFE_EOF
chmod +x "$UNSAFE"

LOG2="$WORK/docker2.log"
install_fake_docker "$LOG2"

set +e
PATH="$BIN:$PATH" \
FAKE_DOCKER_LOG="$LOG2" \
  bash "$UNSAFE" > "$WORK/stdout2.log" 2> "$WORK/stderr2.log"
RC2=$?
set -e

if grep -q '^MUTATION:' "$LOG2"; then
  pass "harness detected unsafe variant (mutation logged)"
else
  fail "harness failed to detect unsafe variant (test lacks discriminating power)"
fi

# ---- Verdict ----
echo ""
if [ "$FAIL" -eq 0 ]; then
  echo "COLLISION-RACE TEST: PASS"
  exit 0
else
  echo "COLLISION-RACE TEST: FAIL" >&2
  exit 1
fi
