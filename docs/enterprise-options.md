# Enterprise options

percheron is being proven on a personal AWS project with one person's Claude subscription.
This page records what would change when an organisation runs it, and the options chosen as
the starting point. None of it is built yet. It is here so the choices are not lost and so
nothing built in the meantime closes them off.

Status of every claim: written 2026-11-13. Facts about Claude Code on Bedrock come from its
documentation. Facts about AgentCore come from secondary sources and have not been checked
against the AWS documentation or tried.

## What changes, in one table

| Concern | Personal setup today | Enterprise starting point |
|---|---|---|
| Model credential | One person's Claude subscription token, named in `agentEnv` | Amazon Bedrock, through the sandbox's IAM role. Nobody holds a token. |
| Sandbox | Docker on one machine (`driver: docker`) | One Fargate task per node, or an AgentCore Code Interpreter session per node |
| Who a caller of the ledger service is | One shared token | The organisation's existing sign-in, so a ruling or a sign-off carries a real identity |
| Deliveries from the forge | A repository webhook with a shared secret | A GitHub App installed by the organisation, which also issues short-lived repository tokens for sandboxes |
| Secrets | Environment variables | A secrets manager, read at start |
| Transport | Plain HTTP on localhost | TLS in front of the service, with only `/v1/webhooks/` reachable from outside |
| Event store | UmaDB: one node, one file, plain gRPC on a private Docker network, a shared key | TLS to the store (`https://` and `PERCHERON_STORE_CA`), the key from a secrets manager, scheduled backups of the file, and a view on running a 0.x single-node store as a system of record. The service reaches the store through one four-function interface (`EventLog`), so another DCB store is one new class. |

## Model credential: Amazon Bedrock

Claude Code can call Claude through Bedrock instead of through an Anthropic account. It uses
the AWS credential chain, so a sandbox that runs under an IAM role needs no secret at all.

What it takes in percheron is configuration, not code. The sandbox adapter already passes
named environment variables to the agent:

- `CLAUDE_CODE_USE_BEDROCK=1`
- `AWS_REGION`
- A pinned model for each alias (`ANTHROPIC_DEFAULT_SONNET_MODEL` and so on). Without a pin
  the default is an Opus-priced model.

The role needs `bedrock:InvokeModel`, `bedrock:InvokeModelWithResponseStream`,
`bedrock:ListInferenceProfiles` and `bedrock:GetInferenceProfile`, limited to the pinned
inference profiles.

| | Subscription token | Bedrock |
|---|---|---|
| Credential | Long-lived, one person's | Short-lived, the role's |
| What a misbehaving agent could reach with it | That person's whole Claude account | The model calls the role allows |
| Cost | Flat | Per token |
| Audit and billing | Per person | Central: CloudTrail, cost tags by team through application inference profiles |
| A shared service | Poor fit: it is tied to an individual | The usual route |

Known costs of the switch:

- A new AWS account starts with low Bedrock quotas. Several agents at once can be throttled.
- A use-case form is submitted once per account, or once for an organisation.
- Claude Code's WebSearch tool is not available on Bedrock.
- A new model can reach Bedrock later than it reaches Anthropic's own API.

Bedrock removes the model credential only. People still need an identity where they act:
`percheron rule`, `percheron accept`, a merge.

## Sandbox: two candidates

The sandbox adapter asks a driver for three things: `ensure` a sandbox for a node, `exec` a
command in it, `remove` it. See "Adapter" in [Extending](extending.md). Each candidate
below is one driver.

| | Fargate task per node | AgentCore Code Interpreter session per node |
|---|---|---|
| `ensure` | Run a task from the sandbox image | Start a session |
| `exec` | ECS Exec, which rides on a Systems Manager session and is clumsy to script | The service's own run-a-command call. The closest match to the driver. |
| Image | percheron's own sandbox image, unchanged | The service's image. Claude Code would be installed at session start. |
| Size | Chosen per task | Reported fixed at 2 vCPU and 8 GB |
| Lifetime | No limit | Default session timeout 15 minutes. The maximum is unconfirmed. |
| Isolation | A microVM per task | A managed session |
| Start time | About a minute | Unmeasured |
| Model credential | The task role | Unconfirmed how a session gets a role |

Fargate is the safer first choice: nothing about it is unknown, and the image and the
adapter stay as they are. Code Interpreter is worth a trial because its API is the driver's
shape, but three things must be confirmed first: the longest session, whether a session can
carry a role that reaches Bedrock, and whether its network mode allows a git clone and push.

Not chosen as a starting point:

- **AgentCore Runtime.** It hosts an agent as a service behind an HTTP contract. percheron
  wants a box it runs commands in. Using it would reshape the adapter.
- **A third-party sandbox vendor** (E2B, Daytona, Modal). Near price parity and good exec
  APIs, but the vendor sees source code, which is a harder approval than one more AWS
  service.
- **Docker on one virtual machine.** This is what the personal setup uses. Containers share
  a kernel and the machine is a single point of failure.

## When to switch

Not before percheron itself is further along. The personal setup stays on the subscription
token and the Docker driver. The switch is made when an organisation is paying for the
account, and it should then be a matter of one new driver and a block of configuration. If
a change to the adapter or the service would make that harder, that is a reason to rethink
the change.
