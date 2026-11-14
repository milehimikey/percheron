#!/bin/sh
# Run the percheron CLI from its image, against the ledger service on this
# machine. Use it from inside an engagement's checkout, which must be under
# the work directory so that paths mean the same inside the container:
#
#   cd /srv/percheron/work/<repo> && sh /opt/percheron/deploy/percheron.sh run engagements/x.yaml
#
# Variables named in PERCHERON_PASS (space separated) are handed through from
# this shell, for example a model credential and a git token.
set -eu
DATA=${PERCHERON_DATA:-/srv/percheron}
ETC=${PERCHERON_ETC:-/etc/percheron}
case "$PWD/" in "$DATA/work/"*) ;; *) echo "run this from under $DATA/work" >&2; exit 2 ;; esac
pass=""
for v in ${PERCHERON_PASS:-}; do pass="$pass -e $v"; done
tty=""; [ -t 0 ] && tty="-it"
# The docker socket lets the controller start sandboxes beside itself. It is
# also root on this machine: only people who already are may run this.
exec docker run --rm $tty --network percheron \
  --env-file "$ETC/control.env" $pass \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$DATA/work:$DATA/work" -w "$PWD" \
  percheron-controller:local "$@"
