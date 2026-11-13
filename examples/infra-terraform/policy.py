#!/usr/bin/env python3
"""The project's own rules over a Terraform plan.

    python3 policy.py <plan.json>

Checkov, run beside this, covers the general ground: encryption, public
buckets, instance metadata, IAM. These few rules are the ones particular to
this project that no scanner knows. A failure names the resource and the rule.
"""
import json, sys

plan = json.load(open(sys.argv[1]))
fails = []
OPEN = {"0.0.0.0/0", "::/0"}
PUBLIC_PORTS = {80, 443}


def resources(mod):
    yield from mod.get("resources", [])
    for child in mod.get("child_modules", []):
        yield from resources(child)


res = list(resources(plan.get("planned_values", {}).get("root_module", {})))


def bad(r, why):
    fails.append(f'{r["address"]}: {why}')


def open_ingress(r, cidrs, lo, hi):
    if not (set(cidrs) & OPEN):
        return
    if lo is None or hi is None or lo != hi or lo not in PUBLIC_PORTS:
        bad(r, f"ingress open to the internet on ports {lo}-{hi}; only 80 and 443 may be")


for r in res:
    t, v = r["type"], r.get("values", {}) or {}
    # Nothing is reachable from the internet except, where a stack needs it, the web ports.
    if t == "aws_security_group":
        for rule in v.get("ingress") or []:
            open_ingress(r, (rule.get("cidr_blocks") or []) + (rule.get("ipv6_cidr_blocks") or []), rule.get("from_port"), rule.get("to_port"))
    elif t == "aws_security_group_rule" and v.get("type") == "ingress":
        open_ingress(r, (v.get("cidr_blocks") or []) + (v.get("ipv6_cidr_blocks") or []), v.get("from_port"), v.get("to_port"))
    elif t == "aws_vpc_security_group_ingress_rule":
        open_ingress(r, [c for c in (v.get("cidr_ipv4"), v.get("cidr_ipv6")) if c], v.get("from_port"), v.get("to_port"))
    # People and pipelines use roles.
    elif t in ("aws_iam_user", "aws_iam_access_key", "aws_iam_user_login_profile"):
        bad(r, "no IAM users or long-lived keys; use roles")
    # A bucket that can be emptied by a destroy is one typo from losing its contents.
    elif t == "aws_s3_bucket" and v.get("force_destroy"):
        bad(r, "force_destroy lets a destroy delete every object")
    # Everything the project creates can be found, and its cost attributed, by one tag.
    if "tags_all" in v and (v.get("tags_all") or {}).get("project") != "percheron":
        bad(r, 'missing the tag project = "percheron" (set default_tags on the provider)')

print(f"policy: {len(res)} resource(s) checked")
for f in fails:
    print(f"FAILED {f}")
sys.exit(1 if fails else 0)
