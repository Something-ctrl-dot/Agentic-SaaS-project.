#!/usr/bin/env bash
# H.4.7I controlled backup-and-restore recovery drill.
# Creates two DISPOSABLE Docker containers, migrates the source, seeds a
# minimal fixture, runs the real backup CLI against the source, runs the
# real restore CLI against the target, verifies data recovery, and
# exercises one negative case. Cleans up only what it created.
#
# REFUSES to run unless DRILL_ALLOW_DESTRUCTIVE=1.
# No existing container, volume, or development database is touched.

set -euo pipefail
umask 077

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# --- Config ---
SRC_NAME="v2h47i-drill-src"
TGT_NAME="v2h47i-drill-tgt"
SRC_PORT="${SRC_PORT:-55556}"
TGT_PORT="${TGT_PORT:-55557}"
SRC_DB="postgres"
TGT_DB="test_restore_1"
PG_USER="postgres"
PG_PASS="postgres"
IMAGE="pgvector/pgvector:pg16"

# Ownership token: proves a container was created by THIS drill run.
# Two drill runs on the same host have different tokens; cleanup only
# touches containers whose label matches the current token.
# The token MUST be cryptographically unpredictable: a name match alone
# is never sufficient proof of ownership for removal.
if command -v openssl >/dev/null 2>&1; then
  RUN_TOKEN=$(openssl rand -hex 16 2>/dev/null || true)
fi
if [ -z "${RUN_TOKEN:-}" ] && [ -r /dev/urandom ]; then
  RUN_TOKEN=$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' || true)
fi
if [ -z "${RUN_TOKEN:-}" ]; then
  echo "FATAL: cannot generate cryptographically unpredictable ownership token" >&2
  exit 4
fi
RUN_TOKEN="v2h47i-${RUN_TOKEN}"
DRILL_LABEL_KEY="v2h47i.drill.run"
DRILL_LABEL="${DRILL_LABEL_KEY}=${RUN_TOKEN}"

SRC_URL="postgres://$PG_USER:$PG_PASS@127.0.0.1:$SRC_PORT/$SRC_DB"
TGT_URL="postgres://$PG_USER:$PG_PASS@127.0.0.1:$TGT_PORT/$TGT_DB"
SRC_URL_INNER="postgres://$PG_USER:$PG_PASS@localhost:5432/$SRC_DB"
TGT_URL_INNER="postgres://$PG_USER:$PG_PASS@localhost:5432/$TGT_DB"

# --- Opt-in guard ---
if [ "${DRILL_ALLOW_DESTRUCTIVE:-0}" != "1" ]; then
  cat <<GUARD_EOF
REFUSED: recovery drill is destructive (creates and removes containers).

This drill will create:
  - container $SRC_NAME on 127.0.0.1:$SRC_PORT (db: $SRC_DB)
  - container $TGT_NAME on 127.0.0.1:$TGT_PORT (db: $TGT_DB)
  - temp dirs under /tmp/v2h47i-backup-*

To run:
  DRILL_ALLOW_DESTRUCTIVE=1 bash scripts/recovery-drill-v2h47i.sh

No existing containers, volumes, or databases are touched.
GUARD_EOF
  exit 2
fi

# --- Resource tracking + trap ---
CREATED_CONTAINERS=()
CREATED_DIRS=()
CREATED_KEY_FILE=""

cleanup() {
  local rc=$?
  echo ""
  echo "[cleanup] rc=$rc"
  if [ "${#CREATED_CONTAINERS[@]}" -gt 0 ]; then
    for cid in "${CREATED_CONTAINERS[@]}"; do
      if ! docker inspect "$cid" >/dev/null 2>&1; then
        continue
      fi
      # A name match is not proof of ownership; require the label token.
      local actual
      actual=$(docker inspect --format "{{index .Config.Labels \"${DRILL_LABEL_KEY}\"}}" "$cid" 2>/dev/null || true)
      if [ "$actual" != "$RUN_TOKEN" ]; then
        echo "[cleanup] SKIP $cid (label mismatch; not owned by this run)" >&2
        continue
      fi
      docker stop "$cid" >/dev/null 2>&1 || true
      docker rm   "$cid" >/dev/null 2>&1 || true
      echo "[cleanup] removed container $cid"
    done
  fi
  if [ "${#CREATED_DIRS[@]}" -gt 0 ]; then
    for d in "${CREATED_DIRS[@]}"; do
      rm -rf "$d" 2>/dev/null || true
      echo "[cleanup] removed dir $d"
    done
  fi
  if [ -n "$CREATED_KEY_FILE" ] && [ -f "$CREATED_KEY_FILE" ]; then
    rm -f "$CREATED_KEY_FILE"
    echo "[cleanup] removed key file"
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM

step() { printf '\n[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
abort() { echo "[abort] $*" >&2; exit 3; }

# --- Preflight ---
step "preflight"
command -v docker >/dev/null || abort "docker not on PATH"
docker image inspect "$IMAGE" >/dev/null 2>&1 || abort "image $IMAGE not cached locally (refusing to pull)"
for p in "$SRC_PORT" "$TGT_PORT"; do
  if lsof -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then abort "port $p in use"; fi
done
for n in "$SRC_NAME" "$TGT_NAME"; do
  if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$n"; then
    abort "container $n already exists"
  fi
done
step "preflight ok"

# --- Create containers ---
create_container() {
  local name=$1 port=$2 db=$3
  step "creating $name on 127.0.0.1:$port"
  local cid
  # Attach ownership label; capture returned container ID. Never track by name.
  if cid=$(docker run -d \
      --name "$name" \
      --label "$DRILL_LABEL" \
      -p "127.0.0.1:$port:5432" \
      -e "POSTGRES_USER=$PG_USER" \
      -e "POSTGRES_PASSWORD=$PG_PASS" \
      -e "POSTGRES_DB=$db" \
      "$IMAGE" 2>/dev/null); then
    # Positively verify the ownership label on the returned container ID
    # BEFORE recording it for cleanup. Never trust an unverified ID.
    local actual
    actual=$(docker inspect --format "{{index .Config.Labels \"${DRILL_LABEL_KEY}\"}}" "$cid" 2>/dev/null || true)
    if [ "$actual" != "$RUN_TOKEN" ]; then
      echo "[create_container] WARN: $cid has unexpected ownership label; not tracking for cleanup (leaving untouched for safety)" >&2
      return 1
    fi
    CREATED_CONTAINERS+=("$cid")
    return 0
  fi
  # docker run failed. It MAY have created a container that failed to start
  # (e.g. port bind failure leaves it in "Created" state). Track it ONLY if
  # its label token matches ours — ownership must be positively established.
  local partial
  partial=$(docker ps -a \
    --filter "name=^${name}\$" \
    --filter "label=${DRILL_LABEL}" \
    --format '{{.ID}}' 2>/dev/null || true)
  if [ -n "$partial" ]; then
    local actual
    actual=$(docker inspect --format "{{index .Config.Labels \"${DRILL_LABEL_KEY}\"}}" "$partial" 2>/dev/null || true)
    if [ "$actual" = "$RUN_TOKEN" ]; then
      CREATED_CONTAINERS+=("$partial")
      echo "[create_container] tracked partial container $partial (owned)" >&2
    fi
  fi
  echo "[create_container] docker run failed for $name; no container with this run's ownership token found - any same-named container is left untouched (cleanup could not safely remove it)" >&2
  return 1
}
create_container "$SRC_NAME" "$SRC_PORT" "$SRC_DB"
create_container "$TGT_NAME" "$TGT_PORT" "$TGT_DB"

# --- Wait readiness ---
wait_ready() {
  local name=$1 i=0
  while ! docker exec "$name" pg_isready -U "$PG_USER" >/dev/null 2>&1; do
    i=$((i+1))
    [ "$i" -gt 60 ] && abort "timeout waiting for $name"
    sleep 1
  done
}
step "waiting for readiness"
wait_ready "$SRC_NAME"
wait_ready "$TGT_NAME"
step "both containers ready"

# --- Migrate source ---
step "running migrations against source"
set +e
(
  cd apps/worker
  DATABASE_URL="$SRC_URL" \
  DATABASE_URL_SUPERUSER="$SRC_URL" \
    npx ts-node --transpile-only src/scripts/migrate.ts >/dev/null 2>&1
)
MIG_RC=$?
set -e
[ "$MIG_RC" -eq 0 ] || abort "migrations failed (rc=$MIG_RC)"
step "migrations ok"

# --- Fixture ---
step "seeding minimal fixture on source"
ORG="00000000-0000-4000-8000-000000000001"
USR="00000000-0000-4000-8000-000000000002"
PRJ="00000000-0000-4000-8000-000000000003"
TSK="00000000-0000-4000-8000-000000000004"
ACC="00000000-0000-4000-8000-000000000005"
LEAD="00000000-0000-4000-8000-000000000006"

docker exec -i "$SRC_NAME" psql -U "$PG_USER" -d "$SRC_DB" -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<SQL || abort "fixture seed failed"
BEGIN;
INSERT INTO app.organizations (id, name) VALUES ('$ORG', 'Drill Org');
INSERT INTO app.users (id, email, full_name) VALUES ('$USR', 'drill@example.com', 'Drill User');
INSERT INTO app.projects (id, organization_id, name) VALUES ('$PRJ', '$ORG', 'Drill Project');
INSERT INTO app.tasks (id, organization_id, project_id, created_by, idempotency_key) VALUES ('$TSK', '$ORG', '$PRJ', '$USR', 'drill-task-1');
INSERT INTO app.accounts (id, organization_id, name, domain, industry) VALUES ('$ACC', '$ORG', 'Drill Account', 'drill-account.example.com', 'Technology');
INSERT INTO app.leads (id, organization_id, account_id, status) VALUES ('$LEAD', '$ORG', '$ACC', 'pending');
COMMIT;
SQL
step "fixture ok"

# --- Backup ---
BACKUP_DIR="$(mktemp -d /tmp/v2h47i-backup-XXXXXX)"
CREATED_DIRS+=("$BACKUP_DIR")
KEY_FILE="$(mktemp /tmp/v2h47i-key-XXXXXX)"
CREATED_KEY_FILE="$KEY_FILE"
head -c 32 /dev/urandom | base64 | tr -d '\n' > "$KEY_FILE"
[ -s "$KEY_FILE" ] || abort "key generation failed"

step "running backup CLI (container mode)"
set +e
(
  cd apps/worker
  DATABASE_URL_SUPERUSER="$SRC_URL" \
  PG_DUMP_CONTAINER="$SRC_NAME" \
  PG_DUMP_CONTAINER_CONN="$SRC_URL_INNER" \
  BACKUP_PRIMARY_DIR="$BACKUP_DIR" \
  BACKUP_SCHEMAS="app" \
  BACKUP_ENCRYPTION_KEY="$(cat "$KEY_FILE")" \
    npx ts-node --transpile-only src/scripts/backup.ts >/dev/null 2>&1
)
BK_RC=$?
set -e
[ "$BK_RC" -eq 0 ] || abort "backup CLI failed (rc=$BK_RC)"

MANIFEST_COUNT=$(find "$BACKUP_DIR" -maxdepth 1 -name '*.manifest.json' | wc -l | tr -d ' ')
[ "$MANIFEST_COUNT" = "1" ] || abort "expected 1 manifest, found $MANIFEST_COUNT"
MANIFEST=$(find "$BACKUP_DIR" -maxdepth 1 -name '*.manifest.json' | head -1)
BACKUP_ID=$(basename "$MANIFEST" .manifest.json)

step "verifying backup artifacts"
[ -f "$BACKUP_DIR/$BACKUP_ID.dump.enc" ] || abort "encrypted dump missing"
[ -f "$BACKUP_DIR/$BACKUP_ID.manifest.json" ] || abort "manifest missing"
node -e "JSON.parse(require('fs').readFileSync('$BACKUP_DIR/$BACKUP_ID.manifest.json','utf8'))" \
  >/dev/null 2>&1 || abort "manifest is not valid JSON"
step "backup ok: id=$BACKUP_ID"

# --- Restore ---
step "running restore CLI against target (container mode)"
set +e
(
  cd apps/worker
  env -u DATABASE_URL -u DATABASE_URL_SUPERUSER -u DATABASE_URL_DISPATCHER \
  RESTORE_TARGET_ENV=disposable \
  RESTORE_TARGET_URL="$TGT_URL" \
  RESTORE_ARTIFACT_DIR="$BACKUP_DIR" \
  RESTORE_ARTIFACT_ID="$BACKUP_ID" \
  RESTORE_PG_RESTORE_CONTAINER="$TGT_NAME" \
  RESTORE_PG_RESTORE_CONTAINER_CONN="$TGT_URL_INNER" \
  RESTORE_PG_RESTORE_TIMEOUT_MS=60000 \
  BACKUP_ENCRYPTION_KEY="$(cat "$KEY_FILE")" \
    npx ts-node --transpile-only src/scripts/restore.ts >/dev/null 2>&1
)
RS_RC=$?
set -e
[ "$RS_RC" -eq 0 ] || abort "restore CLI failed (rc=$RS_RC)"
step "restore ok"

# --- Verify source-vs-target ---
step "comparing row counts (source vs target)"
TABLES=(app.organizations app.users app.projects app.tasks app.accounts app.leads app.product_chunks app.schema_migrations)
MISMATCH=0
for t in "${TABLES[@]}"; do
  S=$(docker exec "$SRC_NAME" psql -U "$PG_USER" -d "$SRC_DB" -tAc "SELECT count(*) FROM $t" 2>/dev/null || echo "ERR")
  T=$(docker exec "$TGT_NAME" psql -U "$PG_USER" -d "$TGT_DB" -tAc "SELECT count(*) FROM $t" 2>/dev/null || echo "ERR")
  if [ "$S" = "$T" ]; then
    echo "  [OK] $t: src=$S tgt=$T"
  else
    echo "  [MISMATCH] $t: src=$S tgt=$T"
    MISMATCH=$((MISMATCH+1))
  fi
done
[ "$MISMATCH" -eq 0 ] || abort "$MISMATCH row-count mismatches"

# --- Verify RLS ---
step "verifying RLS on target"
RLS_COUNT=$(docker exec "$TGT_NAME" psql -U "$PG_USER" -d "$TGT_DB" -tAc \
  "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='app' AND c.relkind='r' AND c.relrowsecurity")
[ "$RLS_COUNT" = "15" ] || abort "expected 15 RLS-enabled tables on target, got $RLS_COUNT"

# --- Verify ledger ---
step "verifying migration ledger on target"
LEDGER=$(docker exec "$TGT_NAME" psql -U "$PG_USER" -d "$TGT_DB" -tAc "SELECT count(*) FROM app.schema_migrations")
[ "$LEDGER" = "12" ] || abort "expected 12 ledger rows, got $LEDGER"

# --- Negative case ---
step "negative case: non-empty target refuses restore (expect exit 1)"
set +e
(
  cd apps/worker
  env -u DATABASE_URL -u DATABASE_URL_SUPERUSER -u DATABASE_URL_DISPATCHER \
  RESTORE_TARGET_ENV=disposable \
  RESTORE_TARGET_URL="$TGT_URL" \
  RESTORE_ARTIFACT_DIR="$BACKUP_DIR" \
  RESTORE_ARTIFACT_ID="$BACKUP_ID" \
  RESTORE_PG_RESTORE_CONTAINER="$TGT_NAME" \
  RESTORE_PG_RESTORE_CONTAINER_CONN="$TGT_URL_INNER" \
  RESTORE_PG_RESTORE_TIMEOUT_MS=60000 \
  BACKUP_ENCRYPTION_KEY="$(cat "$KEY_FILE")" \
    npx ts-node --transpile-only src/scripts/restore.ts >/dev/null 2>&1
)
NEG_RC=$?
set -e
[ "$NEG_RC" -eq 1 ] || abort "negative case expected exit 1, got $NEG_RC"
step "negative case ok: exit=1"

# --- Summary ---
step "DRILL PASSED"
cat <<SUMMARY_EOF

=== DRILL SUMMARY ===
Source:            $SRC_NAME (127.0.0.1:$SRC_PORT/$SRC_DB)
Target:            $TGT_NAME (127.0.0.1:$TGT_PORT/$TGT_DB)
Backup artifacts:  $BACKUP_DIR
Backup ID:         $BACKUP_ID
Encryption key:    ephemeral, discarded on exit

Verified:
  - Real backup CLI: exit 0
  - Manifest present and JSON-valid
  - Real restore CLI: exit 0
  - Row counts match across 8 tables
  - RLS enabled on 15 target tables
  - Migration ledger: 12 rows
  - Negative case (non-empty target): exit 1

Cleanup runs automatically on exit.
SUMMARY_EOF
