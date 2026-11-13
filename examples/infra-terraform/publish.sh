#!/bin/sh
# Commit the plan record, push the branch and open (or update) its pull request.
#   sh publish.sh <key>
# The pull request is what a person approves: merging it is the approval.
key="$1"
root=$(git rev-parse --show-toplevel) || exit 1
cd "$root" || exit 1
say() { echo "FAILED $1"; }
rec="plans/$key"
[ -f "$rec/plan.txt" ] && [ -f "$rec/plan.sha256" ] && [ -f "$rec/cost.json" ] || { say "$rec is incomplete: run the plan and cost steps first"; exit 1; }
git add -A "$rec" "stacks/$key"
if ! git diff --cached --quiet; then git commit -q -m "$key: plan $(cut -c1-12 "$rec/plan.sha256")" || { say "could not commit $rec"; exit 1; }; fi
branch=$(git rev-parse --abbrev-ref HEAD)
git push -q -u origin "$branch" || { say "could not push $branch"; exit 1; }

summary=$(grep -E '^Plan:|^No changes' "$rec/plan.txt" | tail -1)
cost=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("$%.2f a month" % d["monthlyUsd"])' "$rec/cost.json")
body="$root/.plan/$key/pr-body.md"
mkdir -p "$root/.plan/$key"
cat > "$body" <<TXT
## Stack \`$key\`

- **Plan:** ${summary:-see plans/$key/plan.txt}
- **Fixed cost:** $cost (usage not included; lines in \`plans/$key/cost.json\`)
- **Plan hash:** \`$(cat "$rec/plan.sha256")\`

The full plan is in \`plans/$key/plan.txt\`. Merging this pull request approves that plan: the apply step runs the saved plan with this hash and refuses any other. Merge with a merge commit.

Rule on the decisions this node made first (\`percheron decisions\`); the apply waits for them.
TXT
# Only an open pull request is reused: a branch that was merged and then changed again needs a new approval.
url=$(gh pr list --head "$branch" --state open --json url -q '.[0].url' 2>/dev/null)
if [ -n "$url" ]; then
  gh pr edit "$branch" --body-file "$body" >/dev/null || { say "could not update the pull request"; exit 1; }
else
  url=$(gh pr create --head "$branch" --base main --title "$key: plan to apply" --body-file "$body") || { say "could not open the pull request"; exit 1; }
fi
echo "pull request: $url"
exit 0
