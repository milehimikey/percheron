#!/usr/bin/env python3
"""Estimate what a stack costs each month and hold the environment to a ceiling.

    python3 cost.py <plan.json> --stack <key> --ceiling <usd> --out plans/<key>/cost.json

Fixed monthly charges only: what the resources cost by existing. Usage (data
transfer, requests, stored bytes) is not estimated and is listed as such. A
resource type this script does not know fails the check: an unpriced resource
is not a free one. The estimate for this stack is added to the estimates
already merged for the others (plans/*/cost.json on origin/main).

Exit 1: the stack is over the ceiling or names something that has no price,
and its writer can change it. Exit 78: this script could not do its work (no
region, a price lookup that did not answer, a resource type it has no entry
for) and a person has to fix that; a check step with `escalateOn: [78]`
escalates at once instead of sending the writer back.
"""
import glob, json, os, subprocess, sys

args = sys.argv[1:]
plan = json.load(open(args[0]))
opt = dict(zip(args[1::2], args[2::2]))
stack, ceiling, out = opt["--stack"], float(opt["--ceiling"]), opt["--out"]
HOURS = 730


def sh(cmd, env=None):
    return subprocess.run(cmd, capture_output=True, text=True, env=env)


region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or sh(["aws", "configure", "get", "region"]).stdout.strip()
if not region:
    print("FAILED no AWS region: set AWS_REGION")
    sys.exit(78)


def plan_role_env():
    """Price lookups run as the read-only role when it exists, like every step but apply."""
    env = dict(os.environ)
    account = sh(["aws", "sts", "get-caller-identity", "--query", "Account", "--output", "text"]).stdout.strip()
    got = sh(["aws", "sts", "assume-role", "--role-arn", f"arn:aws:iam::{account}:role/percheron-plan", "--role-session-name", f"percheron-cost-{stack}",
              "--query", "Credentials.[AccessKeyId,SecretAccessKey,SessionToken]", "--output", "text"])
    parts = got.stdout.split()
    if got.returncode == 0 and len(parts) == 3:
        env.update(AWS_ACCESS_KEY_ID=parts[0], AWS_SECRET_ACCESS_KEY=parts[1], AWS_SESSION_TOKEN=parts[2])
        env.pop("AWS_PROFILE", None)
    return env


ENV = plan_role_env()

FREE = {
    "aws_vpc", "aws_subnet", "aws_internet_gateway", "aws_route_table", "aws_route", "aws_route_table_association",
    "aws_security_group", "aws_security_group_rule", "aws_vpc_security_group_ingress_rule", "aws_vpc_security_group_egress_rule",
    "aws_default_security_group", "aws_default_network_acl", "aws_default_route_table", "aws_network_acl", "aws_network_acl_rule",
    "aws_vpc_endpoint_route_table_association", "aws_egress_only_internet_gateway",
    "aws_iam_role", "aws_iam_policy", "aws_iam_role_policy", "aws_iam_role_policy_attachment", "aws_iam_instance_profile",
    "aws_iam_openid_connect_provider",
    "aws_s3_bucket_public_access_block", "aws_s3_bucket_versioning", "aws_s3_bucket_server_side_encryption_configuration",
    "aws_s3_bucket_lifecycle_configuration", "aws_s3_bucket_ownership_controls", "aws_s3_bucket_policy",
    "aws_eip_association", "aws_key_pair", "aws_ssm_parameter", "aws_ssm_association", "aws_ssm_document",
    "aws_cloudwatch_log_group", "aws_route53_record", "aws_volume_attachment", "aws_launch_template",
    # Lambda has no fixed charge: it is billed per request and per second of run time (see USAGE).
    "aws_lambda_function", "aws_lambda_function_url", "aws_lambda_permission",
    "terraform_data", "null_resource", "random_id", "random_pet", "random_string",
}
USAGE = {
    "aws_s3_bucket": "storage and requests",
    "aws_cloudwatch_log_group": "ingested and stored logs",
    "aws_lambda_function": "requests and run time",
}
EBS = {"gp3": 0.08, "gp2": 0.10, "st1": 0.045, "sc1": 0.015, "standard": 0.05}


def resources(mod):
    yield from mod.get("resources", [])
    for child in mod.get("child_modules", []):
        yield from resources(child)


def ec2_hourly(itype):
    """On-demand Linux price from the AWS price list."""
    f = [("instanceType", itype), ("regionCode", region), ("operatingSystem", "Linux"), ("tenancy", "Shared"),
         ("preInstalledSw", "NA"), ("capacitystatus", "Used")]
    cmd = ["aws", "pricing", "get-products", "--region", "us-east-1", "--service-code", "AmazonEC2", "--output", "json",
           "--filters"] + [f"Type=TERM_MATCH,Field={k},Value={v}" for k, v in f]
    try:
        got = sh(cmd, ENV)
        if got.returncode != 0:
            raise RuntimeError(got.stderr.strip().splitlines()[-1] if got.stderr.strip() else f"exit {got.returncode}")
        lst = json.loads(got.stdout)["PriceList"]
        for item in lst:
            item = json.loads(item) if isinstance(item, str) else item
            for term in item["terms"]["OnDemand"].values():
                for dim in term["priceDimensions"].values():
                    usd = float(dim["pricePerUnit"]["USD"])
                    if usd > 0:
                        return usd
        print(f"FAILED the price list has no on-demand Linux price for {itype} in {region}")
    except Exception as e:  # noqa: BLE001
        global broken
        broken = True
        print(f"FAILED could not look up the price of {itype} in {region}: {e}")
    return None


lines, unknown, notes, failed, broken = [], [], [], False, False
for r in resources(plan.get("planned_values", {}).get("root_module", {})):
    if r.get("mode") == "data":
        continue
    t, v, addr = r["type"], r.get("values", {}) or {}, r["address"]
    if t in USAGE:
        notes.append(f"{addr}: {USAGE[t]} are charged by use and not estimated")
    if t in FREE or t in ("aws_s3_bucket",):
        continue
    if t == "aws_instance":
        hourly = ec2_hourly(v.get("instance_type"))
        if hourly is None:
            failed = True
            continue
        lines.append((addr, f'{v.get("instance_type")} on demand', hourly * HOURS))
        for d in (v.get("root_block_device") or []) + (v.get("ebs_block_device") or []):
            size, kind = d.get("volume_size") or 8, d.get("volume_type") or "gp3"
            lines.append((addr, f"{size} GB {kind} volume", size * EBS.get(kind, 0.10)))
        if v.get("associate_public_ip_address"):
            lines.append((addr, "public IPv4 address", 0.005 * HOURS))
    elif t == "aws_ebs_volume":
        size, kind = v.get("size") or 8, v.get("type") or "gp3"
        lines.append((addr, f"{size} GB {kind} volume", size * EBS.get(kind, 0.10)))
    elif t == "aws_eip":
        lines.append((addr, "public IPv4 address", 0.005 * HOURS))
    elif t == "aws_nat_gateway":
        lines.append((addr, "NAT gateway, before data", 0.045 * HOURS))
    elif t == "aws_vpc_endpoint":
        if v.get("vpc_endpoint_type") == "Interface":
            n = max(1, len(v.get("subnet_ids") or []))
            lines.append((addr, f"interface endpoint in {n} subnet(s), before data", 0.01 * HOURS * n))
    elif t == "aws_route53_zone":
        lines.append((addr, "hosted zone", 0.50))
    elif t == "aws_kms_key":
        lines.append((addr, "customer managed key", 1.00))
    elif t in ("aws_lb", "aws_alb"):
        lines.append((addr, "load balancer, before usage", 0.0225 * HOURS))
    else:
        unknown.append(f"{addr} ({t})")

mine = round(sum(x[2] for x in lines), 2)
for addr, what, usd in lines:
    print(f"  ${usd:7.2f}  {addr}: {what}")
for n in notes:
    print(f"  note: {n}")
for u in unknown:
    print(f"FAILED cannot price {u}; add it to cost.py as free or with a price")

others = {}
listing = subprocess.run(["git", "ls-tree", "-r", "--name-only", "origin/main", "plans/"], capture_output=True, text=True).stdout.split()
for path in listing:
    if path.endswith("/cost.json") and path.split("/")[1] != stack:
        blob = subprocess.run(["git", "show", f"origin/main:{path}"], capture_output=True, text=True).stdout
        try:
            others[path.split("/")[1]] = float(json.loads(blob)["monthlyUsd"])
        except Exception:  # noqa: BLE001
            pass
total = round(mine + sum(others.values()), 2)
os.makedirs(os.path.dirname(out), exist_ok=True)
json.dump({"stack": stack, "monthlyUsd": mine, "lines": [{"resource": a, "what": w, "usd": round(u, 2)} for a, w, u in lines],
           "notEstimated": notes, "prices": "on-demand list prices; usage is not included"}, open(out, "w"), indent=2)
open(out, "a").write("\n")
print(f"cost: this stack ${mine:.2f} a month; with {len(others)} other stack(s) ${total:.2f}; ceiling ${ceiling:.2f}")
if total > ceiling:
    print(f"FAILED the environment would cost ${total:.2f} a month, above the ceiling of ${ceiling:.2f}")
    failed = True
# What the writer can fix comes first: it is sent back for that, and the rest is still printed.
overCeiling = total > ceiling
if overCeiling or (failed and not broken):
    sys.exit(1)
sys.exit(78 if (broken or unknown) else 0)
