#!/bin/sh
# Plan one stack as the read-only role and keep what a person will approve.
#   sh plan.sh <key>
# Leaves .plan/<key>/tfplan (binary) and plan.json for the checks that follow,
# and writes plans/<key>/plan.txt and plan.sha256 for the pull request. The
# text form hides values Terraform marks sensitive; the JSON does not, so it
# never leaves this machine.
key="$1"
. "$(dirname "$0")/lib.sh"
dir="$root/stacks/$key"; out="$root/.plan/$key"; rec="$root/plans/$key"
mkdir -p "$out" "$rec" || exit 1
assume percheron-plan "$key"
cd "$dir" || die "there is no stacks/$key"
tf_init "$key"
terraform plan -input=false -lock=false -no-color -out="$out/tfplan" > "$out/plan.log" 2>&1 || { tail -40 "$out/plan.log"; die "terraform plan failed for $key"; }
terraform show -json "$out/tfplan" > "$out/plan.json" || die "could not read the plan back"
terraform show -no-color "$out/tfplan" > "$rec/plan.txt" || die "could not render the plan"
shasum -a 256 "$out/tfplan" | cut -d' ' -f1 > "$rec/plan.sha256"
tail -3 "$out/plan.log"
exit 0
