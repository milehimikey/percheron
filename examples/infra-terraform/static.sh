#!/bin/sh
# Static checks on one stack, then commit it. Run from the repository root:
#   sh static.sh <key> <base commit>
# No cloud credentials are used. Every failure prints a line starting FAILED.
key="$1"; base="${2:-origin/main}"
root=$(git rev-parse --show-toplevel) || exit 1
# Exit 78: the machine is wrong, not the stack (see lib.sh).
command -v terraform >/dev/null 2>&1 || { echo "FAILED terraform is not installed on the machine running the pipeline"; exit 78; }
dir="stacks/$key"
fail=0
say() { echo "FAILED $1"; fail=1; }
[ -d "$root/$dir" ] || { say "there is no $dir"; exit 1; }
cd "$root" || exit 1

others=$( (git diff --name-only "$base"; git ls-files --others --exclude-standard) | sort -u | grep -v "^$dir/" | grep -v "^plans/$key/")
[ -z "$others" ] || say "files outside $dir were changed: $(echo $others)"
ls "$dir"/*.tf >/dev/null 2>&1 || { say "$dir has no .tf files"; exit 1; }
[ -f "$dir/smoke.sh" ] || say "$dir/smoke.sh is missing: the stack must say how to tell it works"
if [ "$key" != "bootstrap" ]; then
  grep -qs 'backend "s3"' "$dir"/*.tf || say "$dir declares no backend \"s3\" {} block; state must live in the state bucket"
  if grep -n 'bucket *=\|key *=' "$dir"/*.tf | grep -q 'backend'; then say "leave the backend block empty; the scripts pass the bucket and key"; fi
else
  if grep -qs 'backend "' "$dir"/*.tf; then say "the bootstrap stack declares no backend; the scripts keep its state in the bucket it creates"; fi
fi
if grep -rn 'access_key\|secret_key' "$dir"/*.tf; then say "credentials are written in the stack (the lines above)"; fi

terraform -chdir="$dir" fmt -check -diff -no-color || say "terraform fmt: format the files as shown above"
terraform -chdir="$dir" init -backend=false -input=false -no-color >/dev/null 2>&1 || say "terraform init -backend=false failed in $dir"
terraform -chdir="$dir" validate -no-color || say "terraform validate failed in $dir"
if command -v tflint >/dev/null 2>&1; then
  tflint --chdir="$dir" --no-color || say "tflint reported the problems above"
fi
[ "$fail" -eq 0 ] || exit 1

git add -A "$dir"
if ! git diff --cached --quiet; then
  git commit -q -m "$key: stack" || { say "could not commit $dir"; exit 1; }
fi
exit 0
