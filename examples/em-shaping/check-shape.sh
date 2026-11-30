#!/bin/sh
# Deterministic checks on one shaped slice doc. Run from the workspace root:
#   sh check-shape.sh <root model file> <slice key> [base branch]
# The doc's path comes from the model, so storyline folders work. Every
# failure prints a line starting FAILED that names what to fix.
model="$1"
key="$2"
base="${3:-main}"
# Compare with where this branch left its base, not with the base as it stands now: what
# was committed to the base after the branch was cut is not this node's change.
from=$(git merge-base "$base" HEAD 2>/dev/null) || from="$base"
fail=0
say() { echo "FAILED $1"; fail=1; }

doc=$(em export "$model" 2>/dev/null | python3 -c '
import glob, json, os, sys
key = sys.argv[1]
model_dir = os.path.dirname(sys.argv[2]) or "."
for s in json.load(sys.stdin)["model"]["slices"]:
    if s["key"] == key and (s.get("doc") or {}).get("found"):
        # The path is relative to the file that declares the slice: the root model,
        # or a storyline folder one level down.
        rel = s["doc"]["path"]
        hits = [p for p in [os.path.join(model_dir, rel)] + sorted(glob.glob(os.path.join(model_dir, "*", rel))) if os.path.isfile(p)]
        if len(hits) == 1:
            print(os.path.normpath(hits[0]))
' "$key" "$model")
[ -n "$doc" ] && [ -f "$doc" ] || { say "the model has no slice doc for $key"; exit 1; }

for h in "Intent" "Invariants" "Scenarios" "Open Questions"; do
  grep -q "^## $h" "$doc" || say "$doc has no '## $h' section"
done
if grep -n '{{' "$doc"; then say "template placeholders are left in $doc (the lines above)"; fi
grep -q '^status: draft$' "$doc" || say "frontmatter status must stay 'draft'"
lines=$(wc -l < "$doc" | tr -d ' ')
[ "$lines" -ge 60 ] || say "$doc is still a stub ($lines lines)"
grep -q 'INV-' "$doc" || say "$doc names no invariant ids (INV-...)"
grep -qi 'given' "$doc" || say "$doc has no Given / When / Then scenario"

# What em itself says about this slice's doc: a warning there is a defect in the doc.
warned=$(em validate "$model" 2>&1 | grep -E '^[[:space:]]*(warn|error)[[:space:]]' | grep -F "(slice \"$key\")")
[ -z "$warned" ] || { echo "$warned"; say "em validate reports problems with $key (the lines above)"; }

others=$(git diff --name-only "$from" | grep -v -x -F "$doc")
[ -z "$others" ] || say "files other than $doc were changed: $(echo $others)"
git diff --quiet "$from" -- "$doc" && say "$doc is unchanged from $base"
[ -z "$(git status --porcelain -- "$doc")" ] || say "$doc has uncommitted changes; commit it"

exit $fail
