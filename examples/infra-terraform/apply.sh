#!/bin/sh
# Apply the saved plan a person approved, and nothing else.
#   sh apply.sh <key>
# The approval is the merge: the plan hash on origin/main must be the hash of
# the binary plan saved before the pull request was opened. Terraform itself
# refuses a saved plan when the state has moved since it was made.
key="$1"
. "$(dirname "$0")/lib.sh"
plan="$root/.plan/$key/tfplan"
[ -f "$plan" ] || die "there is no saved plan for $key (.plan/$key/tfplan); nothing is applied without one"
git -C "$root" fetch -q origin main || die "could not fetch origin/main"
approved=$(git -C "$root" show "origin/main:plans/$key/plan.sha256" 2>/dev/null | tr -d '[:space:]')
[ -n "$approved" ] || die "origin/main has no plans/$key/plan.sha256: the plan was not merged"
actual=$(shasum -a 256 "$plan" | cut -d' ' -f1)
[ "$approved" = "$actual" ] || die "the saved plan ($actual) is not the approved one ($approved); plan again and open a new pull request"
echo "applying plan $actual for $key"
assume percheron-apply "$key"
cd "$root/stacks/$key" || exit 1
tf_init "$key"
terraform apply -input=false -no-color "$plan"
code=$?
if [ "$key" = "bootstrap" ] && [ -f terraform.tfstate ] && bucket_exists; then
  aws s3 cp --quiet terraform.tfstate "s3://${state_bucket}/bootstrap/terraform.tfstate" || say "could not copy the bootstrap state to the bucket; it is still in stacks/bootstrap/terraform.tfstate"
fi
[ "$code" -eq 0 ] || die "terraform apply failed for $key; the state holds whatever was created"
exit 0
