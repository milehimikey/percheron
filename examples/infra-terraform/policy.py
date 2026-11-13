#!/usr/bin/env python3
"""A short list of rules over a Terraform plan, in place of a scanner.

    python3 policy.py <plan.json>

Each rule is one a reviewer would otherwise check by eye. It is not a
substitute for Checkov or Trivy; it has no dependency and every rule can be
read here. A failure names the resource and the rule.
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


buckets = pabs = 0
for r in res:
    t, v = r["type"], r.get("values", {}) or {}
    if t == "aws_security_group":
        for rule in v.get("ingress") or []:
            open_ingress(r, (rule.get("cidr_blocks") or []) + (rule.get("ipv6_cidr_blocks") or []), rule.get("from_port"), rule.get("to_port"))
    elif t == "aws_security_group_rule" and v.get("type") == "ingress":
        open_ingress(r, (v.get("cidr_blocks") or []) + (v.get("ipv6_cidr_blocks") or []), v.get("from_port"), v.get("to_port"))
    elif t == "aws_vpc_security_group_ingress_rule":
        open_ingress(r, [c for c in (v.get("cidr_ipv4"), v.get("cidr_ipv6")) if c], v.get("from_port"), v.get("to_port"))
    elif t == "aws_s3_bucket":
        buckets += 1
        if v.get("force_destroy"):
            bad(r, "force_destroy lets a destroy delete every object")
    elif t == "aws_s3_bucket_public_access_block":
        pabs += 1
        for k in ("block_public_acls", "block_public_policy", "ignore_public_acls", "restrict_public_buckets"):
            if v.get(k) is not True:
                bad(r, f"{k} must be true")
    elif t == "aws_instance":
        if ((v.get("metadata_options") or [{}])[0] or {}).get("http_tokens") != "required":
            bad(r, "instance metadata must require a token (metadata_options.http_tokens = \"required\")")
        if ((v.get("root_block_device") or [{}])[0] or {}).get("encrypted") is not True:
            bad(r, "the root volume must be encrypted")
    elif t == "aws_ebs_volume" and v.get("encrypted") is not True:
        bad(r, "the volume must be encrypted")
    elif t in ("aws_iam_user", "aws_iam_access_key", "aws_iam_user_login_profile"):
        bad(r, "no IAM users or long-lived keys; use roles")
    elif t == "aws_iam_role":
        try:
            for s in json.loads(v.get("assume_role_policy") or "{}").get("Statement", []):
                p = s.get("Principal")
                if s.get("Effect") == "Allow" and (p == "*" or (isinstance(p, dict) and p.get("AWS") == "*")) and not s.get("Condition"):
                    bad(r, "the role can be assumed by anyone")
        except ValueError:
            pass
    elif t in ("aws_db_instance", "aws_rds_cluster_instance") and v.get("publicly_accessible"):
        bad(r, "the database must not be publicly accessible")
    if "tags_all" in v and (v.get("tags_all") or {}).get("project") != "percheron":
        bad(r, 'missing the tag project = "percheron" (set default_tags on the provider)')
if buckets > pabs:
    fails.append(f"{buckets} bucket(s) but {pabs} public access block(s): every bucket needs one")

print(f"policy: {len(res)} resource(s) checked")
for f in fails:
    print(f"FAILED {f}")
sys.exit(1 if fails else 0)
