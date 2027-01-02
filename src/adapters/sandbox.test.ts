/**
 * The sandbox adapter against real Docker, with a stand-in agent. Skipped
 * unless PERCHERON_SANDBOX_TEST=1: it needs a Docker daemon and builds a small
 * image (alpine and git) the first time.
 *
 *   PERCHERON_SANDBOX_TEST=1 npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TaskRequest, TaskStatus } from "../contracts/adapter.js";
import { SandboxAdapter } from "./sandbox.js";
import { DockerDriver } from "./sandbox-docker.js";

const on = process.env["PERCHERON_SANDBOX_TEST"] === "1";
const IMAGE = "percheron-sandbox-test:1";

/**
 * Stands in for the agent CLI: commits a change, writes the declared report,
 * and prints a headless-style result. It also reports what it could see, so
 * the test can check that the push token never reached it.
 */
const FAKE_AGENT = `#!/bin/sh
dir=""; prev=""
for a in "$@"; do [ "$prev" = "--add-dir" ] && dir="$a"; prev="$a"; done
[ -n "$FAKE_SLEEP" ] && sleep "$FAKE_SLEEP"
echo "work by the agent" >> agent.txt
git add -A && git commit -q -m "agent work"
{
  echo "token visible to the agent: $(env | grep -c PERCHERON_GIT_TOKEN)"
  echo "agent credential: \${AGENT_SECRET:-none}"
  echo "contract: $(echo "$2" | grep -o '/percheron/briefs/[^ ]*' | head -1)"
  echo "contract readable: $(cat "$(echo "$2" | grep -o '/percheron/briefs/[^ ]*' | head -1)" 2>/dev/null)"
} > "$dir/report.md"
echo '{"result":"{\\"exit\\":\\"done\\",\\"summary\\":\\"ok\\"}","total_cost_usd":0.01,"num_turns":1,"duration_ms":5}'
`;

function sh(cmd: string, args: string[], cwd?: string): string {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "percheron-sandbox-"));
  // The image: git, a shell, and the stand-in agent.
  await writeFile(join(dir, "fake-agent"), FAKE_AGENT);
  await writeFile(
    join(dir, "Dockerfile"),
    "FROM alpine:3\nRUN apk add --no-cache git && git config --system --add safe.directory '*'\nCOPY fake-agent /usr/local/bin/fake-agent\nRUN chmod +x /usr/local/bin/fake-agent\n",
  );
  sh("docker", ["build", "-q", "-t", IMAGE, dir]);
  // The origin: a bare repository on this machine, mounted into every sandbox.
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  sh("git", ["init", "-q", "--bare", "-b", "main", origin]);
  sh("git", ["init", "-q", "-b", "main", seed]);
  await writeFile(join(seed, "README.md"), "seed\n");
  sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], seed);
  sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "seed"], seed);
  sh("git", ["push", "-q", origin, "main"], seed);
  const contract = join(dir, "contract.md");
  await writeFile(contract, "the role contract");
  const prefix = `ptest-${Date.now().toString(36)}`;
  const adapter = new SandboxAdapter({
    driver: new DockerDriver({ mounts: [`${origin}:/origin.git`] }),
    image: IMAGE,
    repo: "/origin.git",
    namePrefix: prefix,
    stateDir: join(dir, "state"),
    gitToken: "not-a-real-token",
    agentCommand: ["fake-agent"],
    agentEnv: { AGENT_SECRET: "for-the-agent-only" },
  });
  const request = (nodeKey: string, key: string, extra: Partial<TaskRequest> = {}): TaskRequest => ({
    idempotencyKey: key,
    role: "writer",
    contractRef: contract,
    context: { key: nodeKey, briefRefs: ["README.md"], facts: {} },
    workspace: { id: nodeKey, kind: "container", location: "/workspace/repo" },
    produces: ["report"],
    ...extra,
  });
  const settle = async (ref: { adapterId: string; id: string }): Promise<Extract<TaskStatus, { state: "exited" }>> => {
    for (let i = 0; i < 100; i++) {
      const s = await adapter.status(ref);
      if (s.state === "exited") return s;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("the task did not exit");
  };
  return { adapter, origin, request, settle, prefix };
}

test("sandbox: clone, run the agent once, copy evidence out, push with a token the agent never sees", { skip: !on }, async () => {
  const { adapter, origin, request, settle } = await fixture();
  const ws = await adapter.provisionWorkspace("n1", { branch: "t/n1", base: "main" });
  try {
    assert.deepEqual(ws, { id: "n1", kind: "container", location: "/workspace/repo" });
    assert.deepEqual(await adapter.provisionWorkspace("n1", { branch: "t/n1", base: "main" }), ws, "provisioning twice is the same workspace");

    const ref = await adapter.createTask(request("n1", "k1"));
    assert.deepEqual(await adapter.createTask(request("n1", "k1")), ref, "the same idempotency key is the same task");
    const done = await settle(ref);
    assert.equal(done.result.exit, "done");
    assert.deepEqual(done.result.spend, { usd: 0.01, wallClockMs: 5 });

    // The evidence is on this machine, where the controller reads it.
    const report = await readFile(done.result.artifacts[0]!.ref, "utf8");
    assert.match(report, /token visible to the agent: 0/);
    assert.match(report, /agent credential: for-the-agent-only/);
    assert.match(report, /contract readable: the role contract/, "a file named by a path on this machine was carried into the sandbox");

    // The agent committed; the adapter pushed. A check sees the agent's files.
    assert.match(sh("git", ["--git-dir", origin, "log", "--format=%s", "t/n1"]), /^agent work\nseed\n$/);
    const check = await adapter.exec(ws, ["cat", "agent.txt"]);
    assert.deepEqual([check.exitCode, check.stdout], [0, "work by the agent\n"]);
    assert.equal((await adapter.exec(ws, ["sh", "-c", "exit 3"])).exitCode, 3);
    assert.equal(sh("git", ["--git-dir", origin, "log", "--format=%s", "t/n1"]).split("\n").filter(Boolean).length, 2, "the task ran once");
  } finally {
    await adapter.releaseWorkspace(ws);
  }
});

test("sandbox: the wall clock is enforced from outside, and a read-only task pushes nothing", { skip: !on }, async () => {
  const { adapter, origin, request, settle } = await fixture();
  const ws = await adapter.provisionWorkspace("n2", { branch: "t/n2", base: "main" });
  try {
    const slow = new SandboxAdapter({ ...(adapter as unknown as { cfg: ConstructorParameters<typeof SandboxAdapter>[0] }).cfg, agentEnv: { FAKE_SLEEP: "30" } });
    const ref = await slow.createTask(request("n2", "slow", { limits: { timeoutMs: 400 } }));
    const killed = await settle(ref);
    assert.equal(killed.result.exit, "failed");
    assert.match(killed.result.violations![0]!, /^timeout: killed after exceeding 400ms/);

    // What a stopped task left is still pushed: the remote branch is the copy that outlives the sandbox.
    assert.equal(sh("git", ["--git-dir", origin, "rev-parse", "t/n2"]), sh("git", ["--git-dir", origin, "rev-parse", "main"]));
  } finally {
    await adapter.releaseWorkspace(ws);
  }
  const ws3 = await adapter.provisionWorkspace("n3", { branch: "t/n3", base: "main" });
  try {
    // The stand-in agent commits whatever it is asked: as a read-only task that is a violation, named, and undone.
    const before = (await adapter.exec(ws3, ["git", "rev-parse", "HEAD"])).stdout;
    const ro = await settle(await adapter.createTask(request("n3", "ro", { readOnly: true })));
    assert.equal(ro.result.exit, "failed");
    assert.match(ro.result.violations![0]!, /^read-only-write: a read-only task changed the repository: committed [0-9a-f]{12}/);
    assert.equal((await adapter.exec(ws3, ["git", "rev-parse", "HEAD"])).stdout, before, "the repository is as the task found it");
    assert.equal((await adapter.exec(ws3, ["git", "status", "--porcelain"])).stdout, "");
    assert.throws(() => sh("git", ["--git-dir", origin, "rev-parse", "--verify", "-q", "t/n3"]), "nothing was pushed for a read-only task");
  } finally {
    await adapter.releaseWorkspace(ws3);
  }
});

test("sandbox: updateBase merges a base that moved into the node's branch and pushes it; a conflict is undone and named", { skip: !on }, async () => {
  const { adapter, origin, request, settle } = await fixture();
  const ws = await adapter.provisionWorkspace("n4", { branch: "t/n4", base: "main" });
  const moveBase = async (file: string, content: string) => {
    const dir = await mkdtemp(join(tmpdir(), "percheron-base-"));
    sh("git", ["clone", "-q", origin, dir]);
    await writeFile(join(dir, file), content);
    sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], dir);
    sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `base: ${file}`], dir);
    sh("git", ["push", "-q", "origin", "main"], dir);
  };
  try {
    await settle(await adapter.createTask(request("n4", "k1"))); // the agent's commit: agent.txt
    await moveBase("ruling.md", "the order of checks\n");
    const merged = await adapter.updateBase("n4", { branch: "t/n4", base: "main" });
    assert.equal(merged.merged, true);
    assert.notEqual(merged.to, merged.from);
    assert.equal((await adapter.exec(ws, ["cat", "ruling.md"])).stdout, "the order of checks\n", "the base's change is in the workspace");
    assert.equal(sh("git", ["--git-dir", origin, "rev-parse", "t/n4"]).trim(), merged.to, "and on the pushed branch");
    assert.deepEqual(await adapter.updateBase("n4", { branch: "t/n4", base: "main" }), { from: merged.to, to: merged.to, merged: true }, "nothing new on the base: nothing to do");

    await moveBase("agent.txt", "the base says otherwise\n");
    const clash = await adapter.updateBase("n4", { branch: "t/n4", base: "main" });
    assert.deepEqual(clash, { from: merged.to, to: merged.to, merged: false, conflicts: ["agent.txt"] });
    assert.equal((await adapter.exec(ws, ["git", "status", "--porcelain"])).stdout, "", "the failed merge was undone");
    assert.equal((await adapter.exec(ws, ["git", "rev-parse", "--verify", "-q", "origin/main"])).exitCode, 0, "the fetched base is there for the agent to merge by hand");
    await assert.rejects(adapter.updateBase("n4", { branch: "t/other", base: "main" }), /is on "t\/n4", not on its branch "t\/other"/);
  } finally {
    await adapter.releaseWorkspace(ws);
  }
});

test("sandbox: does not declare detached workspaces, so replay refuses it", () => {
  // A node's sandbox is named after the node, and commands run inside it: see docs/extending.md.
  const driver = { ensure: async () => {}, exec: async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 0 }), remove: async () => {} };
  const info = new SandboxAdapter({ driver, image: "i", repo: "/origin.git", stateDir: "/nowhere" } as unknown as ConstructorParameters<typeof SandboxAdapter>[0]).info();
  assert.equal(info.id, "sandbox");
  assert.equal(info.detachedWorkspaces, undefined);
});
