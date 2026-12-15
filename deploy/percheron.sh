#!/bin/sh
# Run the percheron CLI from its image, against the ledger service on this
# machine. Use it from inside an engagement's checkout, which must be under
# the work directory so that paths mean the same inside the container:
#
#   cd /srv/percheron/work/<repo> && sh /opt/percheron/deploy/percheron.sh run engagements/x.yaml
#   cd /srv/percheron/work/<repo> && sh /opt/percheron/deploy/percheron.sh stop engagements/x.yaml
#
# Credentials for agents reach the controller in two ways. Variables named in
# PERCHERON_PASS (space separated) are handed through from this shell. And
# when PERCHERON_PARAMS is a Parameter Store path (on AWS: /percheron/agent),
# every parameter under it becomes a variable named after its last segment,
# read with the machine's own role at each run and never written to disk.
set -eu
DATA=${PERCHERON_DATA:-/srv/percheron}
ETC=${PERCHERON_ETC:-/etc/percheron}
# Where the Docker daemon listens on this machine. A rootless daemon listens
# under the user's runtime directory, e.g. /run/user/1000/docker.sock.
SOCK=${PERCHERON_DOCKER_SOCK:-/var/run/docker.sock}
case "$PWD/" in "$DATA/work/"*) ;; *) echo "run this from under $DATA/work" >&2; exit 2 ;; esac
# Each controller is process 1 in a container of its own, so one cannot signal
# another. A `run` container is labelled with the spec it runs, and `stop` is
# done here, from outside: every such container gets SIGTERM, which the
# controller takes as `percheron stop` (it ends its own checks, gives its
# claims back and exits; agents keep running).
label=""
case "${1:-}" in
  run|stop)
    [ -n "${2:-}" ] || { echo "usage: percheron.sh $1 <engagement.yaml>" >&2; exit 2; }
    spec=$(realpath -- "$2")
    ;;
esac
if [ "${1:-}" = "stop" ]; then
  ids=$(docker ps -q --filter "label=percheron.spec=$spec")
  [ -n "$ids" ] || { echo "no controller container is running $spec"; exit 0; }
  # shellcheck disable=SC2086
  docker stop -t 20 $ids >/dev/null
  echo "stopped $(echo "$ids" | wc -l) controller container(s) running $spec; agents keep running, resume with \`run\`"
  exit 0
fi
[ "${1:-}" = "run" ] && label="--label percheron.spec=$spec"
pass=""
for v in ${PERCHERON_PASS:-}; do pass="$pass -e $v"; done
if [ -n "${PERCHERON_PARAMS:-}" ]; then
  # Name<TAB>Value lines, exported one by one. Values never reach a log or an argument list.
  # shellcheck disable=SC2046
  while IFS="$(printf '\t')" read -r name value; do
    [ -n "$name" ] || continue
    v=${name##*/}
    case "$v" in *[!A-Za-z0-9_]*|"") echo "skipping parameter $name: not a variable name" >&2; continue ;; esac
    export "$v=$value"
    pass="$pass -e $v"
  done <<PARAMS
$(aws ssm get-parameters-by-path --path "$PERCHERON_PARAMS" --with-decryption \
    --query 'Parameters[].[Name,Value]' --output text)
PARAMS
fi
tty=""; [ -t 0 ] && tty="-it"
# The docker socket lets the controller start sandboxes beside itself. It is
# also root on this machine: only people who already are may run this.
# shellcheck disable=SC2086
exec docker run --rm $tty $label --network percheron \
  --env-file "$ETC/control.env" $pass \
  -v "$SOCK:/var/run/docker.sock" \
  -v "$DATA/work:$DATA/work" -w "$PWD" \
  percheron-controller:local "$@"
