#!/bin/sh
# Deploy to the percheron machine on AWS, from an operator's shell. Nothing is
# copied from this machine: the instance clones the public repository at the
# commit you name and runs deploy/up.sh there. Commands travel through AWS
# Systems Manager, so the instance needs no inbound access and no key pair.
#
#   AWS_REGION=us-east-2 sh deploy/remote.sh <commit>
#
# Needs the instance running, and an operator who may call ssm:SendCommand.
set -eu
REF="${1:?usage: remote.sh <commit>}"
: "${AWS_REGION:?AWS_REGION must be set}"
REPO=${PERCHERON_REPO:-https://github.com/milehimikey/percheron.git}

ID=$(aws ec2 describe-instances \
  --filters Name=tag:Name,Values=percheron-vm Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].InstanceId' --output text)
[ -n "$ID" ] || { echo "no running instance named percheron-vm; start it first" >&2; exit 1; }

SCRIPT=$(cat <<REMOTE
set -eu
command -v git >/dev/null || dnf install -y -q git
if [ ! -d /opt/percheron/.git ]; then git clone -q "$REPO" /opt/percheron; fi
cd /opt/percheron
git fetch -q origin
git checkout -q --detach "$REF"
sh deploy/up.sh
docker ps --format '{{.Names}} {{.Status}}'
free -m | sed -n 2p
REMOTE
)
PARAMS=$(python3 -c 'import json,sys; print(json.dumps({"commands": sys.argv[1].split("\n"), "executionTimeout": ["1800"]}))' "$SCRIPT")
CMD=$(aws ssm send-command --instance-ids "$ID" --document-name AWS-RunShellScript \
  --comment "percheron deploy $REF" --parameters "$PARAMS" --query Command.CommandId --output text)
echo "[remote] command $CMD on $ID; waiting (a first build takes several minutes)"
while :; do
  S=$(aws ssm get-command-invocation --command-id "$CMD" --instance-id "$ID" --query Status --output text 2>/dev/null || echo Pending)
  case "$S" in Pending|InProgress|Delayed) sleep 10 ;; *) break ;; esac
done
aws ssm get-command-invocation --command-id "$CMD" --instance-id "$ID" --query StandardOutputContent --output text
[ "$S" = "Success" ] || { aws ssm get-command-invocation --command-id "$CMD" --instance-id "$ID" --query StandardErrorContent --output text >&2; echo "[remote] $S" >&2; exit 1; }
