#!/bin/sh
# Start percheron's control plane on one machine with Docker: UmaDB (the event
# store) and the ledger service. Safe to run again: it rebuilds the images and replaces
# the containers, and keeps the data and the secrets.
#
#   sh deploy/up.sh
#
#   PERCHERON_DATA   where the event store keeps its file   (default /srv/percheron)
#   PERCHERON_ETC    where the generated secrets are kept   (default /etc/percheron)
#   PERCHERON_BIND   the address the ledger service is published on (default 127.0.0.1)
#
# The graph projection is switched on when a Neo4j container named percheron-neo4j is
# running on this machine and its credentials are in $PERCHERON_ETC/neo4j.env
# (NEO4J_AUTH=neo4j/<password>). Without those the ledger runs as before, with no graph.
set -eu

HERE=$(cd "$(dirname "$0")/.." && pwd)
DATA=${PERCHERON_DATA:-/srv/percheron}
ETC=${PERCHERON_ETC:-/etc/percheron}
BIND=${PERCHERON_BIND:-127.0.0.1}
# A fixed version: UmaDB is at 0.x and its file format may change between releases.
UMADB_IMAGE=umadb/umadb:0.8.7
ENV_FILE="$ETC/control.env"
STORE_ENV="$ETC/store.env"

say() { echo "[up] $*"; }

# --- secrets: generated here once, never printed, readable by the owner only ---
mkdir -p "$ETC" "$DATA/umadb" "$DATA/work"
if [ ! -f "$ENV_FILE" ]; then
  ( umask 077
    printf 'PERCHERON_LEDGER_TOKEN=%s\n' "$(openssl rand -hex 32)" > "$ENV_FILE"
    printf 'PERCHERON_GITHUB_WEBHOOK_SECRET=%s\n' "$(openssl rand -hex 32)" >> "$ENV_FILE" )
  say "generated $ENV_FILE"
fi
# The event store's key is kept apart from control.env, which the controller is also
# given: only the ledger service talks to the store.
if [ ! -f "$STORE_ENV" ]; then
  ( umask 077
    printf 'UMADB_API_KEY=%s\n' "$(openssl rand -hex 32)" > "$STORE_ENV" )
  say "generated $STORE_ENV"
fi

# --- images ---
say "building images (the first build downloads a JDK and the service's dependencies)"
docker build -q -f "$HERE/deploy/Dockerfile.ledger" -t percheron-ledger:local "$HERE" >/dev/null
docker build -q -f "$HERE/deploy/Dockerfile.controller" -t percheron-controller:local "$HERE" >/dev/null
docker build -q -t percheron-sandbox:base "$HERE/examples/sandbox" >/dev/null
docker build -q -t percheron-sandbox:jvm -f "$HERE/examples/sandbox/Dockerfile.jvm" "$HERE/examples/sandbox" >/dev/null

docker network inspect percheron >/dev/null 2>&1 || docker network create percheron >/dev/null

# --- UmaDB: the event store. Reachable only on the percheron network, and only with its key. ---
# It speaks gRPC without TLS: the network is this machine's own and nothing is published.
if [ "$(docker inspect -f '{{.State.Running}}' percheron-umadb 2>/dev/null || true)" != "true" ]; then
  docker rm -f percheron-umadb >/dev/null 2>&1 || true
  docker run -d --name percheron-umadb --hostname percheron-umadb --network percheron \
    --restart unless-stopped --memory 512m \
    --env-file "$STORE_ENV" \
    -v "$DATA/umadb:/data" \
    "$UMADB_IMAGE" >/dev/null
  say "started UmaDB"
fi
if docker inspect percheron-axon >/dev/null 2>&1; then
  say "an Axon Server container from an earlier setup is still here and is no longer used."
  say "its events were not carried over. Remove it with: docker rm -f percheron-axon"
fi

# --- the graph: optional. The ledger service projects every event into Neo4j. ---
# Neo4j is started by its own unit, on Docker's default network. The ledger
# service reaches it by name, so it is joined to the percheron network here and,
# through a drop-in on its unit, again each time it starts.
GRAPH_ENV=""
if [ -f "$ETC/neo4j.env" ] && [ "$(docker inspect -f '{{.State.Running}}' percheron-neo4j 2>/dev/null || true)" = "true" ]; then
  docker network connect percheron percheron-neo4j 2>/dev/null || true
  if [ -f /etc/systemd/system/percheron-neo4j.service ]; then
    mkdir -p /etc/systemd/system/percheron-neo4j.service.d
    cat > /etc/systemd/system/percheron-neo4j.service.d/percheron-network.conf <<'UNIT'
[Service]
ExecStartPost=/bin/sh -c 'i=0; until docker network connect percheron percheron-neo4j 2>/dev/null; do i=$((i+1)); [ $i -lt 60 ] || exit 0; sleep 1; done'
UNIT
    systemctl daemon-reload
  fi
  # The password is read into this shell and handed on by name, so it is in no argument list.
  PERCHERON_GRAPH_PASSWORD=$(sed -n 's/^NEO4J_AUTH=[^/]*\///p' "$ETC/neo4j.env")
  PERCHERON_GRAPH_USER=$(sed -n 's/^NEO4J_AUTH=\([^/]*\)\/.*/\1/p' "$ETC/neo4j.env")
  export PERCHERON_GRAPH_PASSWORD PERCHERON_GRAPH_USER
  export PERCHERON_GRAPH_URI=bolt://percheron-neo4j:7687
  GRAPH_ENV="-e PERCHERON_GRAPH_URI -e PERCHERON_GRAPH_USER -e PERCHERON_GRAPH_PASSWORD"
  say "graph projection on: bolt://percheron-neo4j:7687"
else
  say "graph projection off: no running percheron-neo4j with $ETC/neo4j.env"
fi

# --- the ledger service: always replaced, so a new build takes effect ---
docker rm -f percheron-ledger >/dev/null 2>&1 || true
# The key is read into this shell and handed on by name, so it is in no argument list.
PERCHERON_STORE_API_KEY=$(sed -n 's/^UMADB_API_KEY=//p' "$STORE_ENV")
export PERCHERON_STORE_API_KEY
# shellcheck disable=SC2086
docker run -d --name percheron-ledger --network percheron \
  --restart unless-stopped --memory 768m \
  --env-file "$ENV_FILE" $GRAPH_ENV \
  -e PERCHERON_STORE_URI=http://percheron-umadb:50051 -e PERCHERON_STORE_API_KEY \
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
