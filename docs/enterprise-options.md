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
| Ledger with more than one writer | A file on one machine, kept to one writing process by a lock beside it | The remote ledger. The file's lock is for one machine and is not a substitute. |
| Clocks | One machine, one clock | Time kept in step on every host that runs a controller, and watched |
| The formal model's checker | `model/check.sh` downloads TLC from GitHub | `TLA_JAR` points at a copy from an internal mirror |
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

## Deliveries from the forge

Today a repository webhook with a shared secret delivers "Pull requests", and, for a gate
the forge can refuse (`failedOn`), "Check runs", "Statuses" and "Pull request reviews".
What changes for an organisation:

- **A GitHub App in place of the webhook.** The App's deliveries are signed the same way,
  with the App's webhook secret, so the service's check does not change. What it
  subscribes to, and the repository permission GitHub asks for each:

  | Event | Permission | Needed for |
  |---|---|---|
  | `pull_request` | `pull_requests: read` | every `pr-merged` gate: the merge, and which commit the pull request is on |
  | `check_run` | `checks: read` | `failedOn.checks` |
  | `status` | `statuses: read` ("Commit statuses") | `failedOn.statuses`, where any CI reports through commit statuses |
  | `pull_request_review` | `pull_requests: read` | `failedOn.reviews` |

  `check_suite` is not needed. Nothing here needs a write permission.

The four gaps recorded when `failedOn` was built, and where each stands:

- **Commit statuses: closed.** Older CI (Jenkins, some hosted services) reports through
  the `status` event and not as a check run. A status is now a fact, marked
  `report: status`, and a gate counts statuses under a key of their own:
  `failedOn.statuses` names a status by its context, and the service keeps the context's
  SHA-256, as it keeps a check run's name. `failure` and `error` failed, `success`
  passed, `pending` says nothing. What to settle for an organisation: a CI that reports
  one context per stage (`ci/build`, `ci/test`) needs each one it counts named in the
  spec, and a context whose text changes per build (a build number in it) cannot be
  named at all, only counted under `statuses: all`. A context is compared without
  regard to case, as GitHub compares it; a check run's name is compared exactly.
  Under `all`, a writer can post any number of failing contexts: the node is sent back
  once on up to 200 of them, and after 200 reports in a node's life the forge no longer
  refuses that node and a person must. That bound is a constant in the controller, not
  a setting.
- **Who can report a check: closed between the two kinds, open within each.** On GitHub
  any user with write access to the repository and a token can set a commit status,
  under any context. Only an app can create a check run. When the two shared one
  namespace, such a user could set `build: success` on a commit and it stood over a
  failed Actions run named `build`. The owner ruled on 2027-01-02 that they are
  separate, and they now are: the service marks each fact `report: check-run` or
  `report: status` by which event the delivery was, the gate keeps the newest report
  per name within each kind, and `failedOn.checks` is compared with check runs only and
  `failedOn.statuses` with statuses only. A status cannot stand in for a check run, nor
  a check run for a status, under a named list or under `all`.
  What is still open, and would have to change for a stricter setup:
  - Within check runs, the source is not pinned. Any app installed on the repository,
    and any workflow whose token has `checks: write`, can report a check run under any
    name, and the newest run of a name stands. A check run's fact carries the `app` slug
    that made it (`github-actions`), so a spec could later pin a named check to one app,
    as branch protection can. That is not built.
  - Within statuses, nothing is pinned: the fact does not record who set the status,
    and any writer can set any context. A gate that counts `statuses` trusts everyone who can write to the
    repository. An organisation that needs more reports through check runs from an app
    it controls, or restricts who holds write access and tokens.
  - A user with write access can also push a workflow change that makes a check run
    pass. That is the forge's to control (rulesets on workflow files, required reviews).
  So `failedOn` remains a way to send work back early, not a control: the control is the
  forge's own branch protection, which can require a check from one named app, and the
  merge a person makes.
- **A check run's time is the reporting app's.** `completed_at` is written by whoever
  made the run. The gate believes it no later than the time the service recorded the
  delivery, so a run dated in the future cannot stand over later ones. A status's and a
  review's times are GitHub's own.
- **Pull requests from forks: closed for what is reported to the repository the pull
  request is in.** GitHub sends a fork's check runs with no pull request and no branch,
  and sends no pull request with any status. The gate now finds the checks by the commit
  the pull request is on. It learns that commit from the node, or from the forge: a
  `pull_request` delivery when the pull request is opened, opened again or pushed to.
  Still open: CI that runs in the fork's own repository reports there. Those deliveries
  carry the fork's name, not this repository's, and are not joined. Joining them would
  let a repository the organisation does not control speak for one it does, so it is
  left out on purpose; inner-source teams whose checks must count run them on the pull
  request in the upstream repository. A fact about a fork's pull request is found by the
  pull request's number only and leaves out the fork's branch name, so a gate that waits
  on a branch name (`candidateRef: branch`) is never cleared or refused by a fork; such
  work names its pull request (`candidateRef: pr`).
- **Missed deliveries: partly closed.** GitHub does not send a failed delivery again by
  itself. It keeps deliveries for three days and sends one again when asked, under the
  delivery id it first had. The service handles that: an id it recorded is not recorded
  twice, an id it missed is recorded, and a delivery that arrives late or out of order
  does not change what stands, because each fact carries the time the forge gives and
  the gate orders by it. What is open is the asking. Finding the failed deliveries and
  asking for them again is a call to GitHub's API, which needs a credential the service
  does not hold: for a repository webhook, a token that can administer the repository's
  webhooks; for an App, the App's own private key. Until that is built it is a person's
  job or a scheduled script's (GitHub publishes one for each kind of webhook), to be run
  after any outage of the service and within three days. A missed delivery leaves a gate
  waiting for a person, which is safe.
- **Required checks are defined twice: open.** An organisation names its required checks
  in branch protection or a ruleset. `failedOn.checks` and `failedOn.statuses` are a second list in the spec and
  can drift from the first. Reading the first from the forge would need a credential the
  controller does not hold today (an App with `administration: read`, or
  `metadata: read` and the rulesets API), and is not built. Until it is, a change to
  branch protection is also a change to the spec.

What else changes:

- **A check is named by a hash.** The service keeps a check name's SHA-256, since anyone
  who can edit a workflow words the name. An auditor reading facts sees a run id and a
  link, and needs the forge to see the name.
- **The agent reads the forge itself.** What failed is not copied to it, so its sandbox
  needs a credential that can read check logs and review comments (`checks: read`,
  `pull_requests: read`, `actions: read` for logs). That is one more scope on the
  short-lived repository token the App issues.
- **The run stays up.** A controller waits while a node is parked at such a gate. Under a
  process manager or as a long-lived task that is the normal shape; as a scheduled job
  that runs and exits it is not, and the schedule has to be frequent enough instead.
- **One delivery path.** Deliveries reach one ledger service. While it is down GitHub
  records each delivery as failed and does not try again; see "Missed deliveries" above.
  Several instances of the service behind a load balancer can share one event store: the
  store refuses the second copy of a delivery whichever instance it reaches.
- **A delivery is trusted by its signature alone.** The delivery id is not signed. A
  party that can read a delivery in transit could send its body again under a new id, and
  it would be recorded as a second fact. The id has to be a GUID, so it cannot carry
  words. The gate takes two reports of one run with one result and one time as one,
  whatever was recorded between them, so the copy neither sends a node back again nor
  supersedes a newer run. It is still a fact on the record that the
  forge did not send. TLS to the service and GitHub's published address ranges at the
  edge are what prevent it.

## Controllers on more than one machine

Three things in percheron hold on one machine and need a decision before a second machine
runs a controller. The first two are built; the last is a setting.

**The ledger.** A ledger in a file has one writing process, kept so by a lock file beside
it (see "The ledger's lock" in [Operations](operations.md)). That lock is for one machine.
It has been tested on a local disk only, not on a network share. A lock from another host
cannot be checked and is taken as held until a person deletes it. Two containers with the
same hostname that share the directory read as one host. An organisation that runs more
than one controller uses the remote ledger, whose conditional writes keep writers apart,
and does not put the file ledger on shared storage.

**Clocks.** Controllers that share an engagement stay off each other's nodes by claims
that lapse after 60 seconds. [The formal model](model.md) shows two controllers never act
on one node at once while the time one stalls, plus the difference between their clocks,
is at most half a claim's life: 30 seconds. Past that it fails. On one machine the clock
difference is nothing. Across machines it is part of the budget, so:

- every host that runs a controller keeps time from the same source (on AWS, the Amazon
  Time Sync Service; how a Fargate task's clock is kept has not been checked here);
- clock offset is monitored, with an alarm well under the 30 seconds;
- a controller host is sized so that one node's work in a tick does not stall for long,
  since stall comes out of the same 30 seconds.

**The model checker.** `model/check.sh` downloads TLC 1.7.4 from GitHub and checks its
SHA-256. A build environment with no route to GitHub, or a rule against fetching tools at
run time, sets `TLA_JAR` to a `tla2tools.jar` from an internal mirror; the script then
downloads nothing. It does not check the hash of a jar given that way, so the mirror is
where the pinned hash is enforced. CI runs the checker in a workflow of its own
(`model.yml`), with Java from `actions/setup-java` (Temurin, downloaded from GitHub's
runner tool cache or from Adoptium) and TLC downloaded from GitHub; a self-hosted runner
with no route out needs Java 11 or later already on it, that step removed or pointed at
an internal mirror, and `TLA_JAR` set.

**The test workflow.** `test.yml` starts UmaDB from Docker Hub (`server/compose.yaml`) and
lets Testcontainers pull Neo4j, and Gradle resolves from Maven Central and the Gradle
plugin portal. Where images and artifacts come from an internal registry, each of the
three needs pointing there: the image names, `TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX`, and
the repositories in `server/settings.gradle.kts` and `build.gradle.kts`.

## When to switch

Not before percheron itself is further along. The personal setup stays on the subscription
token and the Docker driver. The switch is made when an organisation is paying for the
account, and it should then be a matter of one new driver and a block of configuration. If
a change to the adapter or the service would make that harder, that is a reason to rethink
the change.
