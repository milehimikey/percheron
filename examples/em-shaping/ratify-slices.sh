#!/bin/sh
# Record a ratification on reviewed slice docs and commit it. Run from the
# workspace root, after a person has signed off:
#   sh ratify-slices.sh <root model file> "<ratifier name>" <slice key>...
# The name is the person who signed off, never a default: the caller passes it
# from the sign-off. `--no-ref` records the hash of the signed text and no
# commit, so a squash or rebase merge does not leave the record pointing nowhere.
model="$1"; by="$2"; shift 2
[ -n "$model" ] && [ -n "$by" ] && [ "$#" -gt 0 ] || { echo "FAILED usage: ratify-slices.sh <model> <ratifier> <slice key>..."; exit 2; }
fail=0
for key in "$@"; do
  em slice ratify "$model" "$key" --by "$by" --no-ref || { echo "FAILED em slice ratify refused $key"; fail=1; }
done
[ "$fail" -eq 0 ] || exit 1
em slice index "$model" || { echo "FAILED em slice index $model"; exit 1; }
em validate "$model" || { echo "FAILED em validate $model"; exit 1; }
if [ -n "$(git status --porcelain)" ]; then
  git add -A && git commit -q -m "slices ratified by $by: $*" || { echo "FAILED could not commit the ratification"; exit 1; }
fi
exit 0
