#!/bin/sh
# Start percheron's control plane on one machine with Docker: Axon Server and
# the ledger service. Safe to run again: it rebuilds the images and replaces
# the containers, and keeps the data and the secrets.
#
#   sh deploy/up.sh
#
#   PERCHERON_DATA   where Axon Server keeps its files      (default /srv/percheron)
#   PERCHERON_ETC    where the generated secrets are kept   (default /etc/percheron)
#   PERCHERON_BIND   the address the ledger service is published on (default 127.0.0.1)
set -eu

HERE=$(cd "$(dirname "$0")/.." && pwd)
DATA=${PERCHERON_DATA:-/srv/percheron}
ETC=${PERCHERON_ETC:-/etc/percheron}
BIND=${PERCHERON_BIND:-127.0.0.1}
AXON_IMAGE=axoniq/axonserver:2026.0.6
ENV_FILE="$ETC/control.env"

say() { echo "[up] $*"; }

# --- secrets: generated here once, never printed, readable by the owner only ---
mkdir -p "$ETC" "$DATA/axon/data" "$DATA/axon/events" "$DATA/axon/log" "$DATA/work"
if [ ! -f "$ENV_FILE" ]; then
  ( umask 077
    printf 'PERCHERON_LEDGER_TOKEN=%s\n' "$(openssl rand -hex 32)" > "$ENV_FILE"
    printf 'PERCHERON_GITHUB_WEBHOOK_SECRET=%s\n' "$(openssl rand -hex 32)" >> "$ENV_FILE" )
  say "generated $ENV_FILE"
fi

# --- images ---
say "building images (the first build downloads a JDK and the service's dependencies)"
docker build -q -f "$HERE/deploy/Dockerfile.ledger" -t percheron-ledger:local "$HERE" >/dev/null
docker build -q -f "$HERE/deploy/Dockerfile.controller" -t percheron-controller:local "$HERE" >/dev/null
docker build -q -t percheron-sandbox:base "$HERE/examples/sandbox" >/dev/null
docker build -q -t percheron-sandbox:jvm -f "$HERE/examples/sandbox/Dockerfile.jvm" "$HERE/examples/sandbox" >/dev/null

docker network inspect percheron >/dev/null 2>&1 || docker network create percheron >/dev/null

# --- Axon Server: the event store. Reachable only on the percheron network. ---
if [ "$(docker inspect -f '{{.State.Running}}' percheron-axon 2>/dev/null || true)" != "true" ]; then
  docker rm -f percheron-axon >/dev/null 2>&1 || true
  docker run -d --name percheron-axon --hostname percheron-axon --network percheron \
    --restart unless-stopped --memory 1536m \
    -e AXONIQ_AXONSERVER_HOSTNAME=percheron-axon \
    -e AXONIQ_AXONSERVER_STANDALONE_DCB=true \
    -e JAVA_TOOL_OPTIONS=-Xmx1g \
    -v "$DATA/axon/data:/axonserver/data" \
    -v "$DATA/axon/events:/axonserver/events" \
    -v "$DATA/axon/log:/axonserver/log" \
    "$AXON_IMAGE" >/dev/null
  say "started Axon Server"
fi

# --- the ledger service: always replaced, so a new build takes effect ---
docker rm -f percheron-ledger >/dev/null 2>&1 || true
docker run -d --name percheron-ledger --network percheron \
  --restart unless-stopped --memory 768m \
  --env-file "$ENV_FILE" \
  -e AXON_AXONSERVER_SERVERS=percheron-axon:8124 \
  -p "$BIND:8090:8090" \
  percheron-ledger:local >/dev/null
say "started the ledger service on $BIND:8090"

# --- wait until a read goes all the way to the store ---
. "$ENV_FILE"
i=0
until [ "$(docker run --rm --network percheron curlimages/curl:8.11.1 -s -o /dev/null -w '%{http_code}' \
          -H "Authorization: Bearer $PERCHERON_LEDGER_TOKEN" 'http://percheron-ledger:8090/v1/facts?subject=up-check' 2>/dev/null)" = "200" ]; do
  i=$((i + 1))
  [ "$i" -le 60 ] || { say "the ledger service did not answer in time; see: docker logs percheron-ledger"; exit 1; }
  sleep 3
done
say "ready"
