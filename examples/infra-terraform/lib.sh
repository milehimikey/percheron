# Shared by the infra scripts. Source it from the repository root:
#   . "$(dirname "$0")/lib.sh"
# Conventions (the stack writer's brief states the same ones):
#   stacks/<key>/        one Terraform root module per node
#   plans/<key>/         the committed record of the plan a person approves
#   .plan/<key>/         the binary plan and its JSON, never committed
#   percheron-plan       read-only role every step but apply runs as
#   percheron-apply      write role only the apply step runs as
#   percheron-tfstate-<account>-<region>   the state bucket
# The `bootstrap` stack creates the bucket and the roles, so it is the one
# stack that runs as the operator when they do not exist yet, and its state is
# copied to and from the bucket by these scripts instead of a backend.

# Two ways to fail. `die` (exit 1): the stack is wrong, and its writer is sent back with the
# output. `halt` (exit 78): the pipeline or the machine is wrong, and nothing the writer
# changes would help. A check step with `escalateOn: [78]` escalates on it at once; a
# person fixes the cause and runs `percheron retry`.
say() { echo "FAILED $1"; }
die() { say "$1"; exit 1; }
halt() { say "$1"; echo "This is not the stack's fault: a person fixes it, then runs percheron retry."; exit 78; }

root=$(git rev-parse --show-toplevel) || exit 1
command -v terraform >/dev/null 2>&1 || halt "terraform is not installed on the machine running the pipeline"
region="${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region)}}"
[ -n "$region" ] || halt "no AWS region: set AWS_REGION"
export AWS_REGION="$region" AWS_DEFAULT_REGION="$region"
account=$(aws sts get-caller-identity --query Account --output text) || halt "no AWS credentials in the controller's environment (has the session expired?)"
state_bucket="percheron-tfstate-${account}-${region}"

# assume <role> <key>: switch this shell to the role. Retries, because a role
# made a moment ago is not assumable at once.
assume() {
  role="$1"; key="$2"
  # The apply role is denied any change to itself and to the plan role. So a change to the
  # bootstrap stack, which holds both, is applied by the operator who approved it. The gate
  # is unchanged: only the saved plan whose hash was merged is applied.
  if [ "$key" = "bootstrap" ] && [ "$role" = "percheron-apply" ]; then
    echo "NOTICE bootstrap is applied as the operator ($(aws sts get-caller-identity --query Arn --output text | sed 's/.*assumed-role\///; s/\/.*//')): $role may not change the pipeline's own roles"
    return 0
  fi
  if ! aws iam get-role --role-name "$role" >/dev/null 2>&1; then
    [ "$key" = "bootstrap" ] || halt "role $role does not exist; apply the bootstrap stack first"
    echo "NOTICE role $role does not exist yet: bootstrap runs as the operator ($(aws sts get-caller-identity --query Arn --output text | sed 's/.*assumed-role\///; s/\/.*//'))"
    return 0
  fi
  n=0
  while :; do
    creds=$(aws sts assume-role --role-arn "arn:aws:iam::${account}:role/${role}" --role-session-name "percheron-${key}" \
      --duration-seconds 3600 --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null) && break
    n=$((n + 1)); [ "$n" -lt 6 ] || halt "could not assume $role"
    perl -e 'select(undef,undef,undef,5)'
  done
  set -- $creds
  export AWS_ACCESS_KEY_ID="$1" AWS_SECRET_ACCESS_KEY="$2" AWS_SESSION_TOKEN="$3"
  unset AWS_PROFILE
  echo "running as $role"
}

bucket_exists() { aws s3api head-bucket --bucket "$state_bucket" >/dev/null 2>&1; }

# tf_init <key> [lock]: initialise the stack against its state.
tf_init() {
  key="$1"
  if [ "$key" = "bootstrap" ]; then
    terraform init -input=false -no-color >/dev/null || die "terraform init failed in stacks/$key"
    if bucket_exists; then aws s3 cp --quiet "s3://${state_bucket}/bootstrap/terraform.tfstate" terraform.tfstate 2>/dev/null || true; fi
  else
    terraform init -input=false -no-color -reconfigure \
      -backend-config="bucket=${state_bucket}" -backend-config="key=${key}/terraform.tfstate" \
      -backend-config="region=${region}" -backend-config="use_lockfile=true" >/dev/null || die "terraform init failed in stacks/$key (is the state bucket there, and does the stack declare backend \"s3\" {}?)"
  fi
}
