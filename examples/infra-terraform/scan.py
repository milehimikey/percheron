#!/usr/bin/env python3
"""Fail when a plan destroys or replaces anything.

    python3 scan.py <plan.json> [--allow-destroy]

A first apply only creates. A later plan that deletes or replaces a resource
is where data is lost, so it does not pass on its own: a person reruns with
--allow-destroy in the spec for that node, after reading what goes.
"""
import json, sys

plan = json.load(open(sys.argv[1]))
allow = "--allow-destroy" in sys.argv
gone = [f'{c["address"]} ({"replace" if "create" in c["change"]["actions"] else "destroy"})'
        for c in plan.get("resource_changes", []) if "delete" in c["change"]["actions"]]
counts = {}
for c in plan.get("resource_changes", []):
    for a in c["change"]["actions"]:
        counts[a] = counts.get(a, 0) + 1
print("plan actions:", ", ".join(f"{k} {v}" for k, v in sorted(counts.items())) or "none")
if gone and not allow:
    for g in gone:
        print(f"FAILED the plan would remove {g}")
    sys.exit(1)
