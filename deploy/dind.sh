#!/bin/sh
# A Docker daemon for sandboxes whose checks start containers (Testcontainers).
# It is a nested daemon in its own container, on its own network. A sandbox is
# pointed at it and never at this machine's Docker socket, which would make
# any code a check runs root on the machine.
#
#   sh deploy/dind.sh          start it (safe to run again)
#   sh deploy/dind.sh down     stop it; pulled images are kept in a volume
#
# In the engagement spec, put sandboxes on the same network and name the daemon:
#   adapters:
#     sandbox:
#       runArgs: ["--network", "percheron-sandbox",
#                 "-e", "DOCKER_HOST=tcp://percheron-dind:2375",
#                 "-e", "TESTCONTAINERS_HOST_OVERRIDE=percheron-dind"]
#
# The network holds the nested daemon and the sandboxes and nothing else: the
# event store and the ledger service are on `percheron`, which sandboxes do not join.
# The daemon listens without TLS, so every sandbox on the network can use it,
# and it runs privileged. One sandbox can therefore reach containers another
# one started. That is acceptable for one owner's runs and not beyond that.
set -eu
NET=percheron-sandbox
NAME=percheron-dind
IMAGE=docker:27-dind
if [ "${1:-}" = "down" ]; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  echo "[dind] stopped"
  exit 0
fi
docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
if [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null || true)" != "true" ]; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --hostname "$NAME" --network "$NET" --privileged \
    --restart unless-stopped --memory "${PERCHERON_DIND_MEMORY:-2g}" \
    -e DOCKER_TLS_CERTDIR= -v percheron-dind:/var/lib/docker \
    "$IMAGE" --host tcp://0.0.0.0:2375 --tls=false >/dev/null
fi
i=0
until docker exec "$NAME" docker info >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -le 30 ] || { echo "[dind] the nested daemon did not start; see: docker logs $NAME" >&2; exit 1; }
  sleep 2
done
echo "[dind] ready on network $NET as tcp://$NAME:2375"
