#!/usr/bin/env python3
"""Fail when a plan destroys or replaces anything.

    python3 scan.py <plan.json> [--allow-destroy]

A first apply only creates. A later plan that deletes or replaces a resource
is where data is lost, so it does not pass on its own: the person running the
controller names the stack in PERCHERON_ALLOW_DESTROY for that run (or the spec
passes --allow-destroy), and still reads what goes in the pull request.
"""
import json, os, sys

plan = json.load(open(sys.argv[1]))
# The person running the controller may name stacks whose next plan is allowed to
# remove things: PERCHERON_ALLOW_DESTROY="vm,network". The stack is the directory
# the plan sits in (.plan/<key>/plan.json). The plan still goes to a pull request.
stack = os.path.basename(os.path.dirname(os.path.abspath(sys.argv[1])))
allow = "--allow-destroy" in sys.argv or stack in [k.strip() for k in os.environ.get("PERCHERON_ALLOW_DESTROY", "").split(",")]
gone = [f'{c["address"]} ({"replace" if "create" in c["change"]["actions"] else "destroy"})'
        for c in plan.get("resource_changes", []) if "delete" in c["change"]["actions"]]
counts = {}
for c in plan.get("resource_changes", []):
    for a in c["change"]["actions"]:
        counts[a] = counts.get(a, 0) + 1
print("plan actions:", ", ".join(f"{k} {v}" for k, v in sorted(counts.items())) or "none")
if gone and allow:
    for g in gone:
        print(f"ALLOWED by the operator: the plan removes {g}")
if gone and not allow:
    for g in gone:
        print(f"FAILED the plan would remove {g}")
    sys.exit(1)
