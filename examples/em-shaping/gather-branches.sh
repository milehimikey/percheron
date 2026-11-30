#!/bin/sh
# Gather the branches of finished nodes into one branch, so a wave of shaped docs (or any
# set of node branches) is merged once instead of by hand per node. Run from the main
# checkout, with a clean tree:
#   sh gather-branches.sh <target branch> <branch prefix> [base branch]
# Creates <target branch> from the base when it does not exist, then merges every local
# branch whose name starts with <branch prefix> and is not already in it, one merge each.
# A branch that conflicts is left out and named; the rest are still gathered. Nothing is
# pushed. Exit 1 when any branch was left out.
target="$1"; prefix="$2"; base="${3:-main}"
[ -n "$target" ] && [ -n "$prefix" ] || { echo "FAILED usage: gather-branches.sh <target branch> <branch prefix> [base branch]"; exit 2; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "FAILED the checkout has uncommitted changes; commit or stash them first"; exit 2; }
if git rev-parse --quiet --verify "refs/heads/$target" >/dev/null; then
  git switch -q "$target" || exit 2
else
  git switch -q -c "$target" "$base" || { echo "FAILED cannot create $target from $base"; exit 2; }
fi
left=""
count=0
for b in $(git for-each-ref --format='%(refname:short)' "refs/heads/$prefix*"); do
  [ "$b" = "$target" ] && continue
  git merge-base --is-ancestor "$b" HEAD && continue
  if git merge --no-edit --quiet "$b" >/dev/null 2>&1; then
    count=$((count + 1))
    echo "merged $b"
  else
    files=$(git diff --name-only --diff-filter=U | tr '\n' ' ')
    git merge --abort
    echo "FAILED $b conflicts with what is already gathered: $files"
    left="$left $b"
  fi
done
echo "gathered $count branch(es) into $target"
[ -z "$left" ] || { echo "left out:$left"; exit 1; }
exit 0
