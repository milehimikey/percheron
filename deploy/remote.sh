#!/bin/sh
# Deploy to the percheron machine on AWS, from an operator's shell. The source
# of the commit you name is archived here, uploaded to the project's private
# storage bucket, and fetched by the instance through a link that expires in 15
# minutes. The instance then runs deploy/up.sh. So the instance needs no access
# to the repository, and commands travel through AWS Systems Manager: no
# inbound access, no key pair.
#
#   AWS_REGION=us-east-2 sh deploy/remote.sh <commit>
#
# Needs the instance running, and an operator who may write to the bucket and
# call ssm:SendCommand. PERCHERON_BUCKET names the bucket; by default it is the
# account's percheron-storage bucket in this Region.
#
# PERCHERON_BIND is the address the ledger service is published on there. The
# default, 0.0.0.0, is every interface of the machine: its security group, not
# this setting, decides who may reach port 8090. Use 127.0.0.1 to close it.
set -eu
REF="${1:?usage: remote.sh <commit>}"
: "${AWS_REGION:?AWS_REGION must be set}"
cd "$(dirname "$0")/.."
SHA=$(git rev-parse --verify "$REF^{commit}")
BUCKET=${PERCHERON_BUCKET:-percheron-storage-$(aws sts get-caller-identity --query Account --output text)-$AWS_REGION}
KEY="releases/percheron-$SHA.tar.gz"

ID=$(aws ec2 describe-instances \
  --filters Name=tag:Name,Values=percheron-vm Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].InstanceId' --output text)
[ -n "$ID" ] || { echo "no running instance named percheron-vm; start it first" >&2; exit 1; }

TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
git archive --format=tar.gz "$SHA" > "$TMP"
aws s3 cp --quiet "$TMP" "s3://$BUCKET/$KEY"
# The link lets its holder read this one object until it expires. It passes through the command's parameters.
URL=$(aws s3 presign "s3://$BUCKET/$KEY" --expires-in 900)

SCRIPT=$(cat <<REMOTE
set -eu
rm -rf /opt/percheron.new && mkdir -p /opt/percheron.new
curl -fsS -o /tmp/percheron.tar.gz '$URL'
tar -xzf /tmp/percheron.tar.gz -C /opt/percheron.new && rm -f /tmp/percheron.tar.gz
rm -rf /opt/percheron && mv /opt/percheron.new /opt/percheron
echo "$SHA" > /opt/percheron/DEPLOYED
cd /opt/percheron
PERCHERON_BIND=${PERCHERON_BIND:-0.0.0.0} PERCHERON_GRAPH_LEGACY_ENGAGEMENTS='${PERCHERON_GRAPH_LEGACY_ENGAGEMENTS:-}' sh deploy/up.sh
docker ps --format '{{.Names}} {{.Status}}'
free -m | sed -n 2p
REMOTE
)
PARAMS=$(python3 -c 'import json,sys; print(json.dumps({"commands": sys.argv[1].split("\n"), "executionTimeout": ["1800"]}))' "$SCRIPT")
CMD=$(aws ssm send-command --instance-ids "$ID" --document-name AWS-RunShellScript \
  --comment "percheron deploy $SHA" --parameters "$PARAMS" --query Command.CommandId --output text)
echo "[remote] command $CMD on $ID; waiting (a first build takes several minutes)"
while :; do
  S=$(aws ssm get-command-invocation --command-id "$CMD" --instance-id "$ID" --query Status --output text 2>/dev/null || echo Pending)
  case "$S" in Pending|InProgress|Delayed) sleep 10 ;; *) break ;; esac
done
aws ssm get-command-invocation --command-id "$CMD" --instance-id "$ID" --query StandardOutputContent --output text
[ "$S" = "Success" ] || { aws ssm get-command-invocation --command-id "$CMD" --instance-id "$ID" --query StandardErrorContent --output text >&2; echo "[remote] $S" >&2; exit 1; }
