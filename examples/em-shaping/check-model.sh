#!/bin/sh
# Deterministic checks on a modelling change. Run from the workspace root:
#   sh check-model.sh <root model file> [base branch]
# Compares the model in the workspace with the base branch. Every failure
# prints a line starting FAILED that names what to fix.
model="$1"
base="${2:-main}"
# Compare with where this branch left its base, not with the base as it stands now: what
# was committed to the base after the branch was cut is not this node's change.
from=$(git merge-base "$base" HEAD 2>/dev/null) || from="$base"
dir=$(dirname "$model")
fail=0
say() { echo "FAILED $1"; fail=1; }

tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
git archive "$from" | tar -x -C "$tmp" || { say "cannot read the $base branch"; exit 1; }
em export "$model" > "$tmp/now.json" 2>/dev/null || { say "em export $model failed in the workspace"; exit 1; }
if [ -f "$tmp/$model" ]; then
  (cd "$tmp" && em export "$model" > "$tmp/base.json" 2>/dev/null) || { say "em export $model failed on $base"; exit 1; }
else
  # A first model: the base has none, so every slice is new and nothing can have been removed.
  echo '{"model":{"slices":[]}}' > "$tmp/base.json"
fi

python3 - "$tmp/base.json" "$tmp/now.json" <<'PY' || fail=1
import json, sys
base = {s["key"]: s for s in json.load(open(sys.argv[1]))["model"]["slices"]}
now = {s["key"]: s for s in json.load(open(sys.argv[2]))["model"]["slices"]}
bad = 0
removed = sorted(set(base) - set(now))
if removed:
    print("FAILED existing slices were removed or renamed: " + ", ".join(removed)); bad = 1
new = sorted(set(now) - set(base))
if not new:
    print("FAILED the model has no new slice"); bad = 1
for key in new:
    s = now[key]
    if s.get("continuationOf"):
        continue
    if not (s.get("doc") or {}).get("found"):
        print(f"FAILED new slice {key} has no stub doc ({(s.get('doc') or {}).get('reason')})"); bad = 1
print("new slices: " + (", ".join(new) or "none"))
sys.exit(bad)
PY

changed=$(git diff --name-status "$from")
echo "$changed" | grep -E '^[MD][[:space:]].*slices/[^/]+\.md$' && say "an existing slice doc was changed or deleted (the lines above); leave existing docs alone"
# The rules, wherever the model keeps them: at the root, beside the model, or in a storyline folder.
echo "$changed" | grep -E '^[MD][[:space:]]+(.*/)?constitution\.md$' && say "the constitution was changed (the lines above)"
if [ "$dir" = "." ]; then
  echo "$changed" | grep -E '^[MDA][[:space:]]+(src/|build\.gradle|settings\.gradle)' && say "files outside the model were changed (the lines above)"
else
  # A model in its own directory: everything a modelling change touches lives under it.
  echo "$changed" | grep -v -E "^[A-Z][0-9]*[[:space:]]+$dir/" | grep . && say "files outside the model directory $dir were changed (the lines above)"
fi
[ -z "$(git status --porcelain)" ] || say "the workspace has uncommitted changes; commit the model and the stub docs"
[ -n "$changed" ] || say "nothing was changed"
exit $fail
