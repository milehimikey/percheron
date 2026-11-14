#!/bin/sh
# Run the percheron CLI from its image, against the ledger service on this
# machine. Use it from inside an engagement's checkout, which must be under
# the work directory so that paths mean the same inside the container:
#
#   cd /srv/percheron/work/<repo> && sh /opt/percheron/deploy/percheron.sh run engagements/x.yaml
#
# Credentials for agents reach the controller in two ways. Variables named in
# PERCHERON_PASS (space separated) are handed through from this shell. And
# when PERCHERON_PARAMS is a Parameter Store path (on AWS: /percheron/agent),
# every parameter under it becomes a variable named after its last segment,
# read with the machine's own role at each run and never written to disk.
set -eu
DATA=${PERCHERON_DATA:-/srv/percheron}
ETC=${PERCHERON_ETC:-/etc/percheron}
case "$PWD/" in "$DATA/work/"*) ;; *) echo "run this from under $DATA/work" >&2; exit 2 ;; esac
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
exec docker run --rm $tty --network percheron \
  --env-file "$ETC/control.env" $pass \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$DATA/work:$DATA/work" -w "$PWD" \
  percheron-controller:local "$@"
