#!/bin/sh
# Record a review on slice docs and commit it. Run from the workspace root:
#   sh review-slices.sh <root model file> "<reviewer name>" <slice key>...
# `em slice review` refuses a doc with an open question and a name that is not
# on the roster. Running it again with the same name and date changes nothing.
model="$1"; by="$2"; shift 2
[ -n "$model" ] && [ -n "$by" ] && [ "$#" -gt 0 ] || { echo "FAILED usage: review-slices.sh <model> <reviewer> <slice key>..."; exit 2; }
fail=0
for key in "$@"; do
  em slice review "$model" "$key" --by "$by" || { echo "FAILED em slice review refused $key"; fail=1; }
done
[ "$fail" -eq 0 ] || exit 1
em slice index "$model" || { echo "FAILED em slice index $model"; exit 1; }
if [ -n "$(git status --porcelain)" ]; then
  git add -A && git commit -q -m "slices reviewed by $by: $*" || { echo "FAILED could not commit the review"; exit 1; }
fi
exit 0
