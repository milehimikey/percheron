# Deploying the control plane on one machine

This directory runs percheron's shared parts on one machine with Docker: UmaDB (the event store), the
ledger service, and the controller as an image you run on demand. It is the small setup.
[Enterprise options](../docs/enterprise-options.md) records what an organisation would
change.

## What runs

| Container | Image | Reachable from |
|---|---|---|
| `percheron-umadb` | `umadb/umadb` | The `percheron` Docker network only, with the key in `$PERCHERON_ETC/store.env` |
| `percheron-ledger` | built from `server/` | The address in `PERCHERON_BIND`, port 8090. Default: this machine only. |
| the controller | built from `src/` | Started by `percheron.sh`, exits when its run ends |
| one sandbox per node | `percheron-sandbox:base`, or `:jvm` with a JDK and `em` | Started by the controller through the Docker socket |
| `percheron-dind` (optional) | `docker:27-dind` | The `percheron-sandbox` network only: sandboxes, for tests that start containers |

The event store is one file under `$PERCHERON_DATA/umadb` (default `/srv/percheron`).
Engagement checkouts go under `$PERCHERON_DATA/work`.

`percheron.sh` mounts the Docker socket into the controller from `/var/run/docker.sock`.
Where the daemon listens somewhere else, as a rootless one does, name the socket in
`PERCHERON_DOCKER_SOCK` (for example `/run/user/1000/docker.sock`).

## Commands

1. `sh deploy/up.sh` builds the three images and starts UmaDB and the ledger
   service. Run it again after a change: it replaces the service and keeps the data.
2. `cd $PERCHERON_DATA/work/<repo> && sh /opt/percheron/deploy/percheron.sh run <spec>`
   runs the CLI. In the spec, the ledger is `http://percheron-ledger:8090`.
3. `sh deploy/down.sh` stops both. Data and secrets stay.
   `sh deploy/dind.sh` starts a nested Docker daemon for sandboxes whose checks start
   containers (Testcontainers). Read the comment at its top before using it.
4. `AWS_REGION=us-east-2 sh deploy/remote.sh <commit>` does step 1 on the AWS machine,
   from your own shell, through Systems Manager. It uploads an archive of that commit to
   the project's storage bucket under `releases/` and gives the machine a link to it that
   expires in 15 minutes, so the machine needs no access to the repository.

## The graph

When a Neo4j container named `percheron-neo4j` is running on the machine and its
credentials are in `$PERCHERON_ETC/neo4j.env` (`NEO4J_AUTH=neo4j/<password>`), `up.sh`
joins it to the `percheron` network and starts the ledger service with the graph
projection on. `up.sh` neither installs nor starts Neo4j. See `server/README.md` for what the
graph holds and how to ask it questions.

## Secrets

`up.sh` generates two values on first run and writes them to `$PERCHERON_ETC/control.env`
(default `/etc/percheron`), readable by its owner only:

- `PERCHERON_LEDGER_TOKEN`, which every caller of the ledger service must present.
- `PERCHERON_GITHUB_WEBHOOK_SECRET`, which GitHub signs deliveries with. Copy it into the
  webhook's settings on GitHub when you set that up.

They are never printed. `percheron.sh` hands the file to the controller.

A model credential and a git token are not in that file. Two ways to supply them:

- Name the variables in `PERCHERON_PASS` and they are passed through from your shell.
- On AWS, store each as a SecureString parameter under one path and set
  `PERCHERON_PARAMS` to that path, for example `/percheron/agent`. A parameter named
  `/percheron/agent/CLAUDE_CODE_OAUTH_TOKEN` becomes the variable
  `CLAUDE_CODE_OAUTH_TOKEN`. They are read with the machine's role at each run and are
  not written to disk. The spec still names which variables an agent or a git command may
  see (`agentEnv`, `gitTokenEnv`).

## Limits

- The images are built on the machine that runs them. There is no registry.
- The controller holds the Docker socket, which is root on the machine.
- UmaDB is one node and one file, at version 0.x. Nothing here copies the file anywhere:
  back up `$PERCHERON_DATA/umadb` yourself, with the store stopped.
- Nothing restarts a controller that dies. Its claims lapse and the next run carries on.
