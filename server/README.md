# percheron ledger service

An optional ledger for percheron, kept in a DCB event store ([UmaDB](https://umadb.io)) and served over
HTTP. Use it when more than one writer shares an engagement: two controllers, or a
controller and a person ruling while it runs. On one machine with one controller, the file
ledger needs none of this.

## Licence

Everything this module depends on is open source. UmaDB is licensed under MIT or
Apache-2.0, and the service talks to it over gRPC with a client generated at build time
from UmaDB's own protocol definition, kept with its notice in `src/main/proto/umadb/v1`.

## Run it

1. `docker compose up -d` starts UmaDB on port 50051. Without Docker,
   `uvx umadb --db-path ./uma.db` runs the same server.
2. `./gradlew bootRun` starts the service on port 8090. It needs Java 21.
3. Point an engagement at it in the spec:

   ```yaml
   ledger:
     remote: http://localhost:8090
   ```

4. `docker compose down` stops UmaDB when you are done. Add `-v` to delete its data.

If something on the machine already has a port, move it: `UMADB_PORT`, `NEO4J_HTTP_PORT`
and `NEO4J_BOLT_PORT` name the ports `docker compose` publishes (defaults 50051, 7474
and 7687). Point `PERCHERON_STORE_URI` and `PERCHERON_GRAPH_URI` at the ones you chose.

The store is named by three settings:

| Variable | What it is |
|---|---|
| `PERCHERON_STORE_URI` | `http://host:port` or, for a store behind TLS, `https://host:port`. Default `http://localhost:50051`. |
| `PERCHERON_STORE_API_KEY` | The store's API key, when it was started with one. Over `http://` the key crosses the network in the clear. |
| `PERCHERON_STORE_CA` | A PEM file to trust, for a store with its own certificate. |

The service starts whether or not the store is up. While the store is down, a call
answers `503` and says so.

## What it stores

Every write is one event, tagged with its engagement, and with its node when it concerns
one.

| Call | Stored as | Tags |
|---|---|---|
| `POST /v1/engagements/{name}/events` | `percheron.event.<kind>`, the ledger event as JSON | `engagement`, and `node` when the event names one |
| `PUT /v1/engagements/{name}/nodes/{key}` | `percheron.node-state`, the node's pipeline state | `engagement`, `node` |
| `GET /v1/engagements/{name}` | reads every event tagged with the engagement | |

| `POST /v1/webhooks/{system}` | `percheron.fact`, a `fact-observed` event, if the delivery holds one | `subject`, once per id the fact can be asked for by, and `delivery` |
| `GET /v1/facts?subject={id}` | reads every fact tagged with the subject | |

A read returns the events in order, the latest state of each node, and a `position`.

A write may carry a condition, `{ "nodeKey": "...", "after": "<position>" }`. It becomes the
store's own append condition: the write is refused, with HTTP 409 and the current position,
if anything tagged with that node was appended after that position. A write about another
node is not in the way.

## Deliveries from outside systems

`POST /v1/webhooks/github` takes GitHub webhook deliveries. A delivery is checked in this
order, and read only if all three pass:

1. `PERCHERON_GITHUB_WEBHOOK_SECRET` is set. If not, the answer is 503.
2. `X-Hub-Signature-256` is the HMAC-SHA256 of the raw body under that secret. If not, 401.
3. `X-GitHub-Delivery` has not been recorded before. The write carries the condition
   "nothing tagged with this delivery exists", so the store refuses a second copy even
   when two arrive together. The id must be a GUID, as GitHub's are (`8-4-4-4-12`
   hexadecimal digits); anything else is answered 400, because the header is not under
   the signature and the id is kept in the fact.

GitHub sends a delivery again under the id it first had. So one that was recorded is
answered `{"recorded":0,"duplicate":true}` and adds nothing, and one that was missed (the
service or the store was down, and GitHub got no answer or a 503) is recorded when it is
sent again. GitHub does not send a failed delivery again by itself; see "Gates cleared
by the forge" in [Operations](../docs/operations.md).

These deliveries become facts. Everything else is answered with `{"recorded":0}`.

| Delivery | Fact | About |
|---|---|---|
| `pull_request`, closed | `merged` or `closed` | the pull request |
| `pull_request`, opened or reopened | `opened`, with the commit the pull request is on | the pull request |
| `pull_request`, synchronize (its branch was pushed to) | `head-moved`, with the new commit | the pull request |
| `status` | `checks-passed` (state `success`) or `checks-failed` (`failure`, `error`), marked `report: status`; nothing for `pending` | the commit |
| `check_run`, completed | `checks-passed` (concluded `success`, `neutral`, `skipped`) or `checks-failed` (`failure`, `timed_out`, `startup_failure`), marked `report: check-run`; nothing for `cancelled`, `stale`, `action_required` | the commit |
| `pull_request_review`, submitted | `changes-requested` or `approved`; nothing for a review that only comments | the pull request |
| `pull_request_review`, dismissed | `review-dismissed`, with the id of the review it dismisses | the pull request |

A fact carries typed fields only: the repository, numbers, the branch, commits, a
conclusion, an app's slug, a reviewer's account name, a time. It does not carry a title, a
description, a review's words or a check's output. A check's name is worded by whoever
wrote the workflow, so the fact carries its SHA-256 (`checkSha256`) and not the name. A
commit status's `context` is its name and is kept the same way, as `checkSha256`, after
it is folded to lower case: GitHub compares a status context without regard to case, so
`CI/Build` and `ci/build` are one context and have one hash. A check run's name is
hashed as it is written. A status's
`description` and `target_url` are not read. A check run's fact has a `runId` and a
status's a `statusId`.

A check run and a commit status become facts of the same two names, and `report` says
which one a fact is: `check-run` or `status`. The word is the service's own, chosen by
which event the delivery was, and nothing in the delivery can change it. It is part of
what a check is: any user who can write to the repository can set a status under any
context, and only an app can create a check run, so a reader must never let one stand in
for the other. The `pr-merged` observer keeps the newest report per name within each
kind, and compares a spec's `failedOn.checks` with check runs only and its
`failedOn.statuses` with statuses only. A check fact with no `report` (one recorded
before the attribute existed, or read from a service older than it) is counted as
neither, so a controller of this version in front of an older service counts no check
and leaves such gates parked: upgrade the service first.

A fact carries `happenedAt` where the delivery says when the thing happened: when the
check run finished, when the status was reported, when the review was handed in, when the
pull request last changed. It is parsed and written again by the service. Deliveries can
arrive late or out of order, so whoever reads the facts orders them by `happenedAt` and
not by when they were recorded. A dismissal has no time of its own and names the review
it dismisses.

`happenedAt` is what the delivery said, and is not always the forge's own clock. A status's
and a review's times are set by GitHub. A check run's `completed_at` is set by whoever
made the run: an app, or a workflow allowed to write checks. The service keeps it as it
was given, so the record shows what was said. A reader must not believe it later than the
record's own `at`, which is the service's clock: a thing cannot have happened after it
was written down. The `pr-merged` observer takes the earlier of the two. Two facts of the
same moment are ordered by `at`.

Nothing is added up here. Each fact is one observation; whether every check of a commit
passed, or whether a request for changes still stands, is worked out by whoever reads the
facts, because it depends on which checks an engagement counts.

A fact about a pull request is found by `github/<owner>/<repo>/pull/<n>` and by
`github/<owner>/<repo>/branch/<branch>`. A check run's fact is found by
`github/<owner>/<repo>/commit/<sha>`, and also by the pull requests and the branch that
commit is the head of. A run that finishes after its branch has moved on, and any run of
a push to a fork, is found by its commit only. A commit status names no pull request: it
is found by its commit, and by each branch of the repository whose head that commit is.

Every fact about a pull request from a fork (`merged`, `closed`, `opened`, `head-moved`
and the reviews) is found by its number only, and never by a branch of this repository
that has the same name. Its branch name is worded by the fork's owner, so the fact has
`fork: true` in place of `branch`. A pull request whose fork has been deleted is treated
the same way. Before this, a `merged` or `closed` fact of a fork was also filed under
this repository's branch of that name.

So the checks of a pull request are asked for twice: by the pull request, and by the
commit it is on. The second is the only way to a fork's check runs and to every commit
status. The `pr-merged` observer does both.

`check_suite` deliveries are not read: a suite names no check.

## The graph

Set `PERCHERON_GRAPH_URI` (for example `bolt://localhost:7687`; `docker compose up -d`
starts a Neo4j there) and the service keeps a graph of everything in the event store.
`PERCHERON_GRAPH_USER` and `PERCHERON_GRAPH_PASSWORD` are for a Neo4j with a password.
Without the URI there is no graph and nothing else changes.

The graph is a projection, kept by one thread that follows the event store: it can be
emptied and built again from the events at any time, and nothing reads it to decide what
the ledger says. It takes every event name under percheron's prefixes, so a
kind of event the controller starts writing is projected without a change to the service.
An event the graph already holds is never applied twice, whatever delivers it again. If
the event store or the graph database is down, when the service starts or later, the
projection tries again every few seconds and the ledger is served meanwhile. It is for looking at what happened
and for asking questions across engagements.

| Call | What it does |
|---|---|
| `GET /v1/graph` | where the projection stands: `position` (last event applied), `head` (last event stored), counts, `running` (following the store now), the last error |
| `POST /v1/graph/rebuild` | rebuilds the graph: it is emptied and every event is read again. `GET /v1/graph` shows `replaying: true` while it catches up |
| `GET /v1/graph/ask` | the questions the graph answers by name |
| `GET /v1/graph/ask/{name}?engagement=<name>` | one named question about one engagement, with `node` or `class` where the question needs it. Rows, plus `position` and `head`. `percheron graph <spec> <question>` is the same call from the CLI |

Two layers are written.

- **The timeline.** One `Event` node per ledger event, `about` its `Work` item (or its
  `Engagement`), chained in order with `next`. A controller's `claimed` heartbeat is most
  of a log and is not on the timeline; it updates `claimedBy` on the work item.
- **The things.** `Engagement`, `Work`, `Run` (one dispatch of a step), `Evidence` (a check
  result with its measures, a verdict, an artifact a run left, a reviewing step's findings
  counted by severity and class), `Decision`, `Ruling`, `Rule`, `Source`,
  `Actor`, `PullRequest`, `Commit`, `Repo`, and `Spec` (a design document, keyed
  `<model>/<name>`; it keeps the content hash of each version it has been seen at), and
  `CodeSymbol` (a class, object, function or property, keyed by repository, package and
  name; one node however often it is touched).

| Edge | From, to | Written from |
|---|---|---|
| `part_of` | Work to Engagement; PullRequest to Repo; Commit to PullRequest, Repo | any event; a fact |
| `attempt_of` | Run to Work | `dispatched` |
| `used` | Run to Decision, Rule, Source | the dispatch's input manifest; `brief-pinned` |
| `produced` | Run to Evidence, Decision, Commit; Work to PullRequest | `exited`, `decided`, `pr-opened`, a node's `refs.pr`, `gate-cleared` |
| `by` | Run to Actor (`agent/<role>`, with the model on the edge); a `reopened` Event to who did it | `dispatched`, `reopened` |
| `depends_on` | Work to Work | `graph-derived` |
| `serves` | Actor to Engagement, with the adapter and model on the edge | `configured` |
| `implements` | Work to Spec, with the version of the document the work was planned against | `graph-derived` |
| `part_of` | Spec to the Spec it belongs to (a slice's document to its model) | `graph-derived` |
| `cites` | Decision to Spec, with the lines cited, when a citation `path:line` names a known document's path | `decided` |
| `touched` | Work to CodeSymbol, with the commit | `symbols-touched` |
| `touches` | Commit to CodeSymbol | `symbols-touched` |
| `within` | CodeSymbol to the CodeSymbol it is written inside | `symbols-touched` |
| `part_of` | CodeSymbol to Repo | `symbols-touched` |
| `evidences` | Evidence to Work | `check`, `judged`, `exited`, `found` |
| `rules_on`, `by` | Ruling to Decision; Ruling or Rule to Actor | `ruled`, `rule-ratified`, `rule-retired` |
| `concerns`, `cites`, `supersedes`, `applies` | Decision to what it names | `decided` |
| `depends_on` | whatever an agent said rests on a Decision, to it | `decided` (`basis: inferred`) |
| `supported_by` | Rule to Ruling | `rule-proposed` |
| `claimed` | Actor to Work | `claimed` |

Every node's `key` is an id from the event (`<engagement>/<node>`, a decision id,
`github/<owner>/<repo>/pull/<n>`), never one the database made. Every edge carries `basis`
(`observed` when the controller or a translator wrote it from a typed event, `inferred` when
an agent claimed it), `at` and `position`, the event it came from.

Some questions, in Cypher:

```cypher
// What happened to one work item, in order
MATCH (e:Event)-[:about]->(:Work {key: 'cloud-rerun-2026-11/my-account'})
RETURN e.at, e.kind, e.step, e.summary ORDER BY e.position;

// Checks that failed the same way more than once on the same work item
MATCH (w:Work)<-[:evidences]-(v:Evidence {kind: 'check', pass: false})
WITH w, v.fingerprint AS failure, count(*) AS times, collect(v.detail)[0] AS example
WHERE times > 1 RETURN w.key, times, example ORDER BY times DESC;

// How often each class of finding was filed, per engagement
MATCH (v:Evidence {kind: 'found'})-[:evidences]->(:Work)-[:part_of]->(g:Engagement)
UNWIND v.classes AS class RETURN g.key, class, count(*) AS findings ORDER BY findings DESC;

// What each role cost, per engagement
MATCH (r:Run)-[:by]->(a:Actor), (r)-[:attempt_of]->(:Work)-[:part_of]->(g:Engagement)
RETURN g.key, a.role, count(r) AS runs, round(sum(r.usd) * 100) / 100 AS usd ORDER BY usd DESC;

// From a merged pull request to the run that left its head commit
MATCH (pr:PullRequest {state: 'merged'})<-[:part_of {role: 'head'}]-(:Commit)<-[:produced]-(r:Run)
RETURN pr.key, r.ref, r.role, r.model, r.summary;

// From a pull request back to the decisions its work was handed, and who ruled on them
MATCH (pr:PullRequest)<-[:produced]-(w:Work)<-[:attempt_of]-(r:Run)-[:used]->(d:Decision)
OPTIONAL MATCH (d)<-[:rules_on]-(g:Ruling)-[:by]->(a:Actor)
RETURN pr.key, w.key, d.question, d.status, g.reason, a.key;
```

A run's role, model, round, cost, closing sentence and commit come from the `dispatched`
and `exited` events themselves. Events recorded before they carried those fields give a
`Run` its round and generation from the work item's last recorded state, close it by step
rather than by task, and leave its role, cost and commit empty.

An event the projection has no translation for is counted in `skipped`.

A graph belongs to the store it was built from. When the service is pointed at a
different store, the graph's position can be past that store's last event; the projection
then stops, `GET /v1/graph` says so in `error`, and a rebuild puts it right.

## Access

Set `PERCHERON_LEDGER_TOKEN` and every call except a webhook delivery must carry
`Authorization: Bearer <token>`. Give the same variable to each `percheron` process. A
webhook delivery proves itself with its signature instead. With no token set, every caller
is let in.

## Check it

With both running:

```
PERCHERON_LEDGER_URL=http://localhost:8090 npm test
```

runs the ledger contract tests in the TypeScript suite against this service. Without the
variable those tests are skipped. Add `PERCHERON_GITHUB_WEBHOOK_SECRET`, with the value
the service was started with, to also send signed deliveries and read the facts back. Add
`PERCHERON_LEDGER_TOKEN` if the service was started with one.

`./gradlew test` runs the service's own tests, which need no event store: the ledger's
rules run on a store in memory. Set `PERCHERON_TEST_STORE_URI=http://localhost:50051` to
also hold a running UmaDB to the contract the service relies on
(`PERCHERON_TEST_STORE_API_KEY` and `PERCHERON_TEST_STORE_CA` for one with a key or its
own certificate). The graph projection's tests start a Neo4j container and are skipped
when Docker is not running.

## Limits

- A read sources the engagement's whole stream every time. Fine for an engagement of a few
  thousand events; a long one wants a projection or a cached read.
- The service uses the event store directly, through the four functions of `EventLog`.
  There are no commands, entities or event processors.
- UmaDB is one node keeping one file, at version 0.x. There is no replication: back the
  file up with the store stopped. The store keeps no time of its own, so each event's
  time is the service's clock, carried in the event's metadata.
- The graph is kept by one thread in the service. The graph holds its own position,
  written in the same transaction as each batch's writes, and the thread begins there
  when the service starts. One instance of the service may run it: a second would apply
  nothing twice, but both would do the work.
- One shared token, and no notion of who a caller is. Enough to keep strangers out; not
  an identity system. The service speaks plain HTTP: put TLS in front of it.
- A delivery that never arrives is never noticed. Nothing asks the forge what was missed.
