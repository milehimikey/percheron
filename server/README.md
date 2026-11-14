# percheron ledger service

An optional ledger for percheron, kept in a DCB event store (Axon Server) and served over
HTTP. Use it when more than one writer shares an engagement: two controllers, or a
controller and a person ruling while it runs. On one machine with one controller, the file
ledger needs none of this.

## Licence

This module depends on `io.axoniq.framework:axon-server-connector`, part of the commercial
Axoniq Framework, and on Axon Server. Both are free for development. Running either in
production, which includes a server left running for more than 14 days, needs your own
Axoniq licence. The rest of percheron has no such dependency.

## Run it

1. `docker compose up -d` starts Axon Server with DCB switched on. Its dashboard is at
   http://localhost:8024.
2. `./gradlew bootRun` starts the service on port 8090. It needs Java 21.
3. Point an engagement at it in the spec:

   ```yaml
   ledger:
     remote: http://localhost:8090
   ```

4. `docker compose down` stops Axon Server when you are done. Add `-v` to delete its data.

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
   when two arrive together.

Today one kind of delivery becomes a fact: a pull request closed, as `merged` or `closed`.
Everything else is answered with `{"recorded":0}`. The fact carries the repository, the
number, the branch and the commits. It does not carry the title or the description.

A fact is found by `github/<owner>/<repo>/pull/<n>` and by
`github/<owner>/<repo>/branch/<branch>`.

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

`./gradlew test` runs the service's own tests, which need no Axon Server.

## Limits

- A read sources the engagement's whole stream every time. Fine for an engagement of a few
  thousand events; a long one wants a projection or a cached read.
- The service uses the storage engine directly. There are no commands, entities or event
  processors yet.
- One shared token, and no notion of who a caller is. Enough to keep strangers out; not
  an identity system. The service speaks plain HTTP: put TLS in front of it.
- A delivery that never arrives is never noticed. Nothing asks the forge what was missed.
