#!/bin/sh
# Scan one stack's plan with Checkov. Run from the repository root:
#   sh checkov.sh <key>
# Reads .plan/<key>/plan.json. A `.checkov.yaml` at the repository root holds the
# checks the project has decided to skip, each with its reason. No credentials
# are used. Every failure prints a line starting FAILED. Exit 1: the stack fails
# a check. Exit 78: the scan could not run, which is not the stack's fault (see lib.sh).
key="$1"
root=$(git rev-parse --show-toplevel) || exit 1
plan="$root/.plan/$key/plan.json"
[ -f "$plan" ] || { echo "FAILED there is no plan for $key (.plan/$key/plan.json)"; exit 78; }
command -v checkov >/dev/null 2>&1 || { echo "FAILED checkov is not installed on the machine running the pipeline (uv tool install checkov)"; exit 78; }
set -- -f "$plan" --framework terraform_plan --quiet -o json
[ -f "$root/.checkov.yaml" ] && set -- "$@" --config-file "$root/.checkov.yaml"
checkov "$@" 2>/dev/null | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except ValueError:
    print("FAILED checkov produced no report"); sys.exit(78)
d = d if isinstance(d, dict) else d[0]
s, failed = d.get("summary", {}), d.get("results", {}).get("failed_checks", [])
print("checkov: %s passed, %s failed, %s skipped" % (s.get("passed", 0), s.get("failed", 0), s.get("skipped", 0)))
for f in failed:
    print("FAILED %s on %s: %s" % (f["check_id"], f["resource"], f["check_name"]))
if failed:
    print("Fix the stack. If a check does not fit this project, a person adds it to .checkov.yaml with the reason; do not edit that file. Exit blocked and name the check.")
sys.exit(1 if failed else 0)
'
