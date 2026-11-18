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

import type { ExecResult, TaskRequest, TaskStatus } from "../contracts/adapter.js";
import { SandboxAdapter, type SandboxDriver } from "./sandbox.js";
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
    const ro = await settle(await adapter.createTask(request("n3", "ro", { readOnly: true })));
    assert.equal(ro.result.exit, "done");
    assert.throws(() => sh("git", ["--git-dir", origin, "rev-parse", "--verify", "-q", "t/n3"]), "nothing was pushed for a read-only task");
  } finally {
    await adapter.releaseWorkspace(ws3);
  }
});

/** A driver that runs nothing and keeps what it was asked to run: enough to read the agent's flags without Docker. */
class RecordingDriver implements SandboxDriver {
  readonly id = "recording";
  readonly calls: string[][] = [];
  async ensure(): Promise<void> {}
  async exec(_name: string, argv: string[]): Promise<ExecResult> {
    this.calls.push(argv);
    return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
  }
  async remove(): Promise<void> {}
}

test("sandbox, read-only: Read/Grep/Glob plus one write rule scoped to the task's own artifacts dir, and no edit mode", async () => {
  const driver = new RecordingDriver();
  const adapter = new SandboxAdapter({ driver, image: "i", repo: "/origin.git", namePrefix: "p", stateDir: await mkdtemp(join(tmpdir(), "percheron-sandbox-ro-")) });
  const request = (extra: Partial<TaskRequest>): TaskRequest => ({
    idempotencyKey: "e/n1/review/r0",
    role: "reviewer",
    contractRef: "roles/reviewer.md",
    context: { key: "n1", briefRefs: [], facts: {} },
    workspace: { id: "n1", kind: "container", location: "/workspace/repo" },
    produces: ["findings"],
    ...extra,
  });
  const flags = async (req: TaskRequest) => {
    driver.calls.length = 0;
    await adapter.createTask(req);
    const launch = driver.calls.find((argv) => argv.includes("--allowedTools"));
    assert.ok(launch, "the agent was launched");
    return { launch, tools: (launch[launch.indexOf("--allowedTools") + 1] ?? "").split(","), artifactsDir: launch[launch.indexOf("--add-dir") + 1]! };
  };

  const ro = await flags(request({ readOnly: true }));
  assert.match(ro.artifactsDir, /^\/percheron\/evidence\/reviewer-[0-9a-f]{8}$/, "inside the sandbox, outside the clone");
  assert.deepEqual(ro.tools, ["Read", "Grep", "Glob", `Edit(/${ro.artifactsDir}/**)`], "without the rule the reviewer's findings.md is a denied write");
  assert.equal(ro.launch.includes("--permission-mode"), false, "no acceptEdits for a read-only task");

  const rw = await flags(request({ idempotencyKey: "e/n1/implement/r0", role: "implementer" }));
  assert.deepEqual(rw.tools, ["Read", "Write", "Edit", "Bash", "Grep", "Glob"], "a writing task's tools are unchanged");
});
