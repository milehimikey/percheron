#!/bin/sh
# Ask the stack whether it works, as the read-only role.
#   sh smoke.sh <key>
# Runs stacks/<key>/smoke.sh, which the stack's author wrote. It gets AWS_REGION
# and read-only credentials, and must exit 0 only when the resources answer.
# Tried for about six minutes: a machine takes a few to boot and install.
key="$1"
. "$(dirname "$0")/lib.sh"
[ -f "$root/stacks/$key/smoke.sh" ] || die "stacks/$key/smoke.sh is missing"
assume percheron-plan "$key"
cd "$root/stacks/$key" || exit 1
n=0
while :; do
  sh ./smoke.sh && exit 0
  n=$((n + 1)); [ "$n" -lt 18 ] || die "stacks/$key/smoke.sh did not pass after $n tries"
  echo "smoke: not yet, trying again in 20s"
  perl -e 'select(undef,undef,undef,20)'
done
