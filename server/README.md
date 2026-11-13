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

A read returns the events in order, the latest state of each node, and a `position`.

A write may carry a condition, `{ "nodeKey": "...", "after": "<position>" }`. It becomes the
store's own append condition: the write is refused, with HTTP 409 and the current position,
if anything tagged with that node was appended after that position. A write about another
node is not in the way.

## Check it

With both running:

```
PERCHERON_LEDGER_URL=http://localhost:8090 npm test
```

runs the ledger contract tests in the TypeScript suite against this service. Without the
variable those tests are skipped.

## Limits

- A read sources the engagement's whole stream every time. Fine for an engagement of a few
  thousand events; a long one wants a projection or a cached read.
- The service uses the storage engine directly. There are no commands, entities or event
  processors yet.
- No authentication. Bind it to localhost or put it behind something that has some.
