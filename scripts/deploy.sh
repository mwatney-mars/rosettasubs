#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

UPSTREAM_FILE="deploy/nginx/upstream.conf"
PROXY_CONTAINER="rosettasubs-proxy"
DATA_DIR="$(grep -E '^ROSETTA_DATA_DIR=' .env 2>/dev/null | head -n1 | cut -d= -f2- | tr -d ' "\r' || true)"
if [[ -z "$DATA_DIR" ]]; then
  DATA_DIR="data"
fi
ACTIVE_SLOT_PATH="${DATA_DIR}/.active-slot"

detect_active_slot() {
  if grep -q "rosettasubs-green:7000" "$UPSTREAM_FILE" 2>/dev/null; then
    echo "green"
  else
    echo "blue"
  fi
}

ACTIVE_SLOT="$(detect_active_slot)"
if [[ "$ACTIVE_SLOT" == "blue" ]]; then
  NEW_SLOT="green"
else
  NEW_SLOT="blue"
fi

OLD_CTR="rosettasubs-${ACTIVE_SLOT}"
NEW_CTR="rosettasubs-${NEW_SLOT}"

echo "[deploy] active=${ACTIVE_SLOT} -> deploying=${NEW_SLOT}"

# Ensure proxy is running
if ! docker ps --format '{{.Names}}' | grep -qx "$PROXY_CONTAINER"; then
  echo "[deploy] starting proxy container"
  docker compose up -d proxy
fi

# Build new image without affecting active container
docker compose build "$NEW_CTR"

# Ensure active-slot marker matches current live container before booting standby
mkdir -p "$DATA_DIR"
printf '%s\n' "$ACTIVE_SLOT" > "$ACTIVE_SLOT_PATH"

# Start standby slot (reads .active-slot != SLOT_NAME -> waits for promote before flushing disk)
docker compose up -d --no-deps --force-recreate "$NEW_CTR"

echo "[deploy] waiting for ${NEW_CTR} /health..."
HEALTHY=0
for _ in $(seq 1 90); do
  if docker exec "$NEW_CTR" wget -qO- http://127.0.0.1:7000/health >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 1
done

if [[ "$HEALTHY" -ne 1 ]]; then
  echo "[deploy] ERROR: ${NEW_CTR} failed healthcheck; aborting (active ${OLD_CTR} untouched)"
  docker stop -t 5 "$NEW_CTR" >/dev/null 2>&1 || true
  exit 1
fi

OLD_RUNNING=0
if docker ps --format '{{.Names}}' | grep -qx "$OLD_CTR"; then
  OLD_RUNNING=1
fi

# Prepare handoff on old slot (flush + pause persistence)
if [[ "$OLD_RUNNING" -eq 1 ]]; then
  echo "[deploy] preparing handoff on ${OLD_CTR}"
  docker exec "$OLD_CTR" wget -qO- --post-data="" http://127.0.0.1:7001/internal/prepare-handoff >/dev/null
fi

# Promote new slot (reloads fresh metrics/sync-signals, marks .active-slot, resumes persistence)
echo "[deploy] promoting ${NEW_CTR}"
if ! docker exec "$NEW_CTR" wget -qO- --post-data="" http://127.0.0.1:7001/internal/promote >/dev/null; then
  echo "[deploy] ERROR: promote failed on ${NEW_CTR}; rolling back"
  if [[ "$OLD_RUNNING" -eq 1 ]]; then
    docker exec "$OLD_CTR" wget -qO- --post-data="" http://127.0.0.1:7001/internal/cancel-handoff >/dev/null || true
  fi
  docker stop -t 5 "$NEW_CTR" >/dev/null 2>&1 || true
  exit 1
fi

# Atomically swap nginx upstream and reload gracefully (0ms gap)
TMP_CONF="deploy/nginx/.upstream.conf.tmp"
cat > "$TMP_CONF" <<EOF
upstream rosettasubs_app {
  server ${NEW_CTR}:7000;
  keepalive 32;
}

upstream rosettasubs_stats {
  server ${NEW_CTR}:7001;
  keepalive 8;
}
EOF
mv "$TMP_CONF" "$UPSTREAM_FILE"

if ! docker exec "$PROXY_CONTAINER" nginx -t >/dev/null 2>&1; then
  echo "[deploy] ERROR: nginx -t failed; restoring ${ACTIVE_SLOT}"
  cat > "$TMP_CONF" <<EOF
upstream rosettasubs_app {
  server ${OLD_CTR}:7000;
  keepalive 32;
}

upstream rosettasubs_stats {
  server ${OLD_CTR}:7001;
  keepalive 8;
}
EOF
  mv "$TMP_CONF" "$UPSTREAM_FILE"
  printf '%s\n' "$ACTIVE_SLOT" > "$ACTIVE_SLOT_PATH"
  if [[ "$OLD_RUNNING" -eq 1 ]]; then
    docker exec "$OLD_CTR" wget -qO- --post-data="" http://127.0.0.1:7001/internal/cancel-handoff >/dev/null || true
  fi
  docker stop -t 5 "$NEW_CTR" >/dev/null 2>&1 || true
  exit 1
fi

docker exec "$PROXY_CONTAINER" nginx -s reload
echo "[deploy] traffic switched to ${NEW_CTR}"

# Wait for old slot in-flight requests to drain, then stop gracefully
if [[ "$OLD_RUNNING" -eq 1 ]]; then
  echo "[deploy] draining ${OLD_CTR} (6s)..."
  sleep 6
  docker stop -t 15 "$OLD_CTR" >/dev/null
  echo "[deploy] stopped ${OLD_CTR}"
fi

# Final smoke check through public front door
curl -sf http://127.0.0.1:7000/health >/dev/null
echo "[deploy] OK — live on ${NEW_SLOT}"
