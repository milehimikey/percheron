/**
 * t3 adapter: dispatch through the CLI, the thread-state mapping, and the
 * sweeps that stand in for what the CLI cannot enforce. A fake `t3` binary
 * stands in for the real one: it records its argv, runs a scripted "agent"
 * in the project folder at `thread start`, and replays canned `show --json`
 * documents. No real T3 calls.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { T3Adapter, resolveT3Model, DEFAULT_T3_MODELS } from "./t3.js";
import type { TaskRequest, TaskStatus } from "../contracts/adapter.js";

const execFileAsync = promisify(execFile);

let root: string;
let repo: string;
let fake: string;
let fakeDir: string;

/**
 * The fake CLI. State lives in $FAKE_T3_DIR:
 *   calls.log            every invocation, args separated by \x1f, one per line
 *   projects             registered project paths
 *   prompt-<thread>.txt  the stdin of each `thread start`
 *   show-<thread>.json   what `thread show` prints (the test writes it)
 *   list.json            what `thread list` prints
 * Env: FAKE_ACT, a shell snippet run in the project folder at `thread start`
 * with $ARTIFACTS set from the prompt; FAKE_START_FAIL=1 fails the start
 * after the thread exists (a lost response); FAKE_REMOVE_REFUSE=1 refuses an
 * unforced `project remove`.
 */
const FAKE = `#!/bin/bash
set -u
D="$FAKE_T3_DIR"
mkdir -p "$D"
( IFS=$'\\x1f'; echo "$*" ) >> "$D/calls.log"
last="\${@: -1}"
case "$1 $2" in
  "project add")
    if grep -qxF "$last" "$D/projects" 2>/dev/null; then echo "ERROR ProjectAlreadyExistsError: An active project already exists for '$last'." >&2; exit 1; fi
    echo "$last" >> "$D/projects"; echo "Added project p1 at $last."; exit 0 ;;
  "project remove")
    if [[ " $* " != *" --force "* && -n "\${FAKE_REMOVE_REFUSE:-}" ]]; then echo "ERROR invalid_request" >&2; exit 1; fi
    echo "Removed project."; exit 0 ;;
  "thread start")
    n=$(( $(ls "$D" | grep -c '^prompt-') + 1 )); id="th-$n"
    cat > "$D/prompt-$id.txt"
    title=""; prev=""; for a in "$@"; do [ "$prev" = "--title" ] && title="$a"; prev="$a"; done
    printf '[{"threadId":"%s","title":"%s"}]' "$id" "$title" > "$D/list.json"
    project="\${@: -2:1}"
    ARTIFACTS=$(sed -n 's/^Deliverables — write each as a file in \\(.*\\):$/\\1/p' "$D/prompt-$id.txt")
    if [ -n "\${FAKE_ACT:-}" ]; then ( cd "$project" && ARTIFACTS="$ARTIFACTS" bash -c "$FAKE_ACT" ); fi
    if [ -n "\${FAKE_START_FAIL:-}" ]; then echo "ERROR server went away" >&2; exit 1; fi
    printf '{"threadId":"%s","projectId":"p1","runId":"run-%s"}\\n' "$id" "$n"; exit 0 ;;
  "thread show")
    f="$D/show-$last.json"; [ -f "$f" ] || { echo "ERROR no such thread" >&2; exit 1; }; cat "$f"; exit 0 ;;
  "thread list")
    cat "$D/list.json" 2>/dev/null || echo "[]"; exit 0 ;;
esac
echo "fake t3: unhandled $*" >&2; exit 2
`;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "percheron-t3-"));
  repo = join(root, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "README.md"), "hello\n");
  await writeFile(join(repo, "src", "a.txt"), "original\n");
  await writeFile(join(repo, ".gitignore"), ".percheron/\n");
  const git = (...a: string[]) => execFileAsync("git", a, { cwd: repo });
  await git("init", "-q", "-b", "main");
  await git("-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
  await git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "seed");
  fake = join(root, "t3");
  await writeFile(fake, FAKE);
  await chmod(fake, 0o755);
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function fresh(env: Record<string, string> = {}) {
  fakeDir = await mkdtemp(join(root, "fake-"));
  for (const k of ["FAKE_ACT", "FAKE_START_FAIL", "FAKE_REMOVE_REFUSE"]) delete process.env[k];
  process.env["FAKE_T3_DIR"] = fakeDir;
  Object.assign(process.env, env);
}

const adapter = (extra: Partial<ConstructorParameters<typeof T3Adapter>[0]> = {}) =>
  new T3Adapter({ repoRoot: repo, engagement: "eng", t3Bin: fake, ...extra });

const calls = async () => (await readFile(join(fakeDir, "calls.log"), "utf8")).trim().split("\n").map((l) => l.split("\x1f"));

function request(key: string, extra: Partial<TaskRequest> = {}): TaskRequest {
  return {
    idempotencyKey: `eng/${key}/implement/r${Math.floor(Math.random() * 1e6)}`,
    role: "implementer",
    contractRef: "roles/implementer.md",
    context: { key, briefRefs: [], facts: {} },
    workspace: { id: key, kind: "worktree", location: "" },
    produces: ["report"],
    ...extra,
  };
}

/** A `thread show --json` document, as t3 v0.1.9 prints it. */
function show(id: string, status: string, text?: string, extra: Record<string, unknown> = {}) {
  const runId = `run-${id}`;
  return JSON.stringify({
    thread: {
      threadId: id, title: "t", link: `https://app.t3.codes/threads/x/${id}`, status, latestRunId: runId, activeRunId: null,
      providerInstanceId: "claudeAgent", model: "claude-haiku-4-5", runtimeMode: "full-access", runCount: 1, itemCount: 4,
      pendingRequestCount: 0, createdAt: "2026-11-13T10:00:00.000Z", updatedAt: "2026-11-13T10:00:42.000Z", ...extra,
    },
    messages: text === undefined ? [] : [{ role: "assistant", runId, text }],
  });
}
const setShow = (id: string, doc: string) => writeFile(join(fakeDir, `show-${id}.json`), doc);
const DONE = 'All good.\n{"exit":"done","summary":"did it"}';

async function exited(a: T3Adapter, ref: { adapterId: string; id: string }): Promise<Extract<TaskStatus, { state: "exited" }>["result"]> {
  const s = await a.status(ref);
  assert.equal(s.state, "exited", JSON.stringify(s));
  return (s as Extract<TaskStatus, { state: "exited" }>).result;
}

test("models: provider/model passes through; aliases map; a bare name goes to claudeAgent", () => {
  assert.deepEqual(resolveT3Model("codex/gpt-6.1-sol", DEFAULT_T3_MODELS), { provider: "codex", model: "gpt-6.1-sol" });
  assert.deepEqual(resolveT3Model("sonnet", DEFAULT_T3_MODELS), { provider: "claudeAgent", model: "claude-sonnet-5-5" });
  assert.deepEqual(resolveT3Model("claude-haiku-4-5", DEFAULT_T3_MODELS), { provider: "claudeAgent", model: "claude-haiku-4-5" });
  assert.deepEqual(resolveT3Model("fast", { fast: "claudeAgent/claude-haiku-4-5" }), { provider: "claudeAgent", model: "claude-haiku-4-5" });
});

test("guarantees are declared as kept: read-only and confinement by sweep, no budget, no turns, no cancel", () => {
  assert.deepEqual(adapter().info().guarantees, { readOnly: "sweep", budgetUsd: "none", maxTurns: "none", deadline: "sweep", cancel: false, workspaceConfinement: "sweep" });
  assert.equal(adapter({ confine: false }).info().guarantees.workspaceConfinement, "none");
});

test("provision: percheron's worktree, registered as a T3 project once; a second provision is idempotent", async () => {
  await fresh();
  const a = adapter();
  const ws = await a.provisionWorkspace("prov", { branch: "impl/prov", base: "main" });
  assert.equal(ws.location, join(repo, ".percheron", "worktrees", "prov"));
  const { stdout } = await execFileAsync("git", ["branch", "--show-current"], { cwd: ws.location });
  assert.equal(stdout.trim(), "impl/prov");
  await a.provisionWorkspace("prov");
  const adds = (await calls()).filter((c) => c[0] === "project" && c[1] === "add");
  assert.equal(adds.length, 2, "asked twice; the second ProjectAlreadyExists is taken as success");
  assert.deepEqual(adds[0], ["project", "add", "--title", "eng · prov", ws.location]);
  await a.releaseWorkspace(ws);
});

test("createTask: thread start on the worktree project, prompt on stdin, title and model; idempotent; a fresh adapter resumes", async () => {
  await fresh({ FAKE_ACT: 'echo "# report" > "$ARTIFACTS/report.md"; echo work > work.txt' });
  const a = adapter();
  const ws = await a.provisionWorkspace("start");
  const req = request("start", { workspace: ws, model: "codex/gpt-6.1-sol" });
  const ref = await a.createTask(req);
  assert.deepEqual(await a.createTask(req), ref, "a repeated key returns the same task");
  const starts = (await calls()).filter((c) => c[0] === "thread" && c[1] === "start");
  assert.equal(starts.length, 1, "and starts no second thread");
  const round = req.idempotencyKey.split("/").at(-1);
  assert.deepEqual(starts[0], ["thread", "start", "--title", `eng · start · implement ${round} · ${ref.id.slice(0, 8)}`, "--provider", "codex", "--model", "gpt-6.1-sol", "--json", ws.location, "-"]);
  const prompt = await readFile(join(fakeDir, "prompt-th-1.txt"), "utf8");
  assert.match(prompt, /You are the "implementer" worker for work node "start"/);
  assert.match(prompt, /report: .*\/\.percheron\/evidence\/start\/implementer-[0-9a-f]{8}\/report\.md/);

  assert.deepEqual(await a.status(ref), { state: "running" }, "the server did not answer: running, ask again");
  await setShow("th-1", show("th-1", "starting"));
  assert.deepEqual(await a.status(ref), { state: "queued" });
  await setShow("th-1", show("th-1", "running"));
  assert.deepEqual(await a.status(ref), { state: "running" });
  await setShow("th-1", show("th-1", "completed", DONE));
  const r = await exited(adapter(), ref); // a fresh adapter: the record is on disk
  assert.equal(r.exit, "done");
  assert.equal(r.violations, undefined);
  assert.deepEqual(r.artifacts.map((x) => x.kind), ["report"]);
  assert.equal(r.spend.usd, undefined, "T3 reports no spend: unknown, not zero");
  assert.equal(r.spend.wallClockMs, 42_000);
  assert.equal(r.transcriptRef, "https://app.t3.codes/threads/x/th-1");
  assert.ok(existsSync(join(ws.location, "work.txt")), "the thread ran in the worktree");
  assert.deepEqual(await a.status(ref), { state: "exited", result: r }, "collected once, then read from the record");
  await a.releaseWorkspace(ws);
});

test("status: the last message must be the latest run's assistant reply with a legal exit; failed runs fail; waiting is blocked", async () => {
  await fresh();
  const a = adapter();
  const ws = await a.provisionWorkspace("map");
  const cases: Array<[string, string, string | undefined, Record<string, unknown>, string]> = [
    ["no declaration", "completed", "I did some things.", {}, "failed"],
    ["earlier run's reply", "completed", DONE, { latestRunId: "run-other" }, "failed"],
    ["handoff", "completed", '{"exit":"handoff","summary":"over to you"}', {}, "handoff"],
    ["run failed", "failed", DONE, {}, "failed"],
    ["interrupted", "interrupted", undefined, {}, "failed"],
    ["waiting for an answer", "running", undefined, { pendingRequestCount: 1 }, "blocked"],
  ];
  for (const [name, status, text, extra, want] of cases) {
    const ref = await a.createTask(request("map", { workspace: ws }));
    const n = (await calls()).filter((c) => c[1] === "start").length;
    await setShow(`th-${n}`, show(`th-${n}`, status, text, extra));
    const r = await exited(a, ref);
    assert.equal(r.exit, want, name);
    if (want === "blocked") assert.equal(r.transcriptRef, `https://app.t3.codes/threads/x/th-${n}`, "the thread is the pointer");
  }
  await a.releaseWorkspace(ws);
});

test("launch: a refused start with no thread is a failed launch; a lost response is recovered from the title", async () => {
  await fresh();
  const a = adapter();
  const ws = await a.provisionWorkspace("launch");
  process.env["FAKE_START_FAIL"] = "1";
  // The fake creates the thread, then fails the response: the thread exists, the id is lost.
  const ref = await a.createTask(request("launch", { workspace: ws }));
  await setShow("th-1", show("th-1", "completed", DONE));
  // list.json carries the thread under this task's title: found, adopted, collected.
  const r = await exited(a, ref);
  assert.equal(r.exit, "done", "the launch was recovered and the thread's own exit read");
  assert.equal(r.violations, undefined);
  assert.equal(r.transcriptRef, "https://app.t3.codes/threads/x/th-1");

  // This time T3 has no thread under the title either: the launch failed.
  const lost = await a.createTask(request("launch", { workspace: ws }));
  await writeFile(join(fakeDir, "list.json"), "[]");
  const r2 = await exited(a, lost);
  assert.equal(r2.exit, "failed");
  assert.match(r2.violations?.[0] ?? "", /^launch-failed: no T3 thread for this task: ERROR server went away/);
  await a.releaseWorkspace(ws);
});

test("read-only sweep: a reviewer's writes and commits are quarantined, the worktree put back exactly, the task failed", async () => {
  await fresh({
    FAKE_ACT: [
      'echo "# findings" > "$ARTIFACTS/findings.md"',
      "echo reviewer-new > src/new.txt",
      "echo reviewer-edit > src/a.txt",
      "echo reviewer-edit > dirty.txt",
      "git -c user.email=r@r -c user.name=r commit -qam 'reviewer commit'",
    ].join("; "),
  });
  const a = adapter();
  const ws = await a.provisionWorkspace("ro");
  // The implementer left uncommitted work behind; the reviewer must not lose it.
  await writeFile(join(ws.location, "dirty.txt"), "implementer wip\n");
  const headBefore = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: ws.location })).stdout.trim();
  const statusBefore = (await execFileAsync("git", ["status", "--porcelain"], { cwd: ws.location })).stdout;

  const ref = await a.createTask(request("ro", { workspace: ws, role: "reviewer", readOnly: true, produces: ["findings"] }));
  await setShow("th-1", show("th-1", "completed", DONE));
  const r = await exited(a, ref);
  assert.equal(r.exit, "failed");
  assert.equal(r.violations?.length, 1, JSON.stringify(r.violations));
  assert.match(r.violations![0]!, /^read-only-write: a read-only task changed its workspace/);
  assert.match(r.violations![0]!, /moved HEAD/);
  assert.match(r.violations![0]!, /3 path\(s\) changed: dirty\.txt, src\/a\.txt, src\/new\.txt/);
  assert.deepEqual(r.artifacts.map((x) => x.kind), ["findings"], "its deliverable is still collected, outside the worktree");

  assert.equal((await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: ws.location })).stdout.trim(), headBefore);
  assert.equal((await execFileAsync("git", ["status", "--porcelain"], { cwd: ws.location })).stdout, statusBefore);
  assert.equal(await readFile(join(ws.location, "src", "a.txt"), "utf8"), "original\n");
  assert.equal(await readFile(join(ws.location, "dirty.txt"), "utf8"), "implementer wip\n");
  assert.ok(!existsSync(join(ws.location, "src", "new.txt")));
  const q = join(repo, ".percheron", "quarantine", ref.id, "workspace");
  assert.equal(await readFile(join(q, "src", "new.txt"), "utf8"), "reviewer-new\n");
  assert.match(await readFile(join(q, "commits.patch"), "utf8"), /reviewer commit/);
  await a.releaseWorkspace(ws);
});

test("read-only sweep: a reviewer that only writes its deliverable passes", async () => {
  await fresh({ FAKE_ACT: 'echo "# findings" > "$ARTIFACTS/findings.md"; cat README.md > /dev/null' });
  const a = adapter();
  const ws = await a.provisionWorkspace("ro-clean");
  const ref = await a.createTask(request("ro-clean", { workspace: ws, role: "reviewer", readOnly: true, produces: ["findings"] }));
  await setShow("th-1", show("th-1", "completed", DONE));
  const r = await exited(a, ref);
  assert.equal(r.exit, "done");
  assert.equal(r.violations, undefined);
  await a.releaseWorkspace(ws);
});

test("confinement sweep: a write to the main checkout fails the task and is quarantined", async () => {
  await fresh({ FAKE_ACT: `echo "# report" > "$ARTIFACTS/report.md"; echo stray > "$REPO/src/escaped.txt"` });
  process.env["REPO"] = repo;
  const a = adapter();
  const ws = await a.provisionWorkspace("esc");
  const ref = await a.createTask(request("esc", { workspace: ws }));
  await setShow("th-1", show("th-1", "completed", DONE));
  const r = await exited(a, ref);
  assert.equal(r.exit, "failed");
  assert.match(r.violations?.[0] ?? "", /^workspace-escape: 1 path\(s\) written to the main checkout .* src\/escaped\.txt/);
  assert.ok(!existsSync(join(repo, "src", "escaped.txt")));
  await a.releaseWorkspace(ws);
  delete process.env["REPO"];
});

test("release: the project is removed without --force by default (threads kept), with it when asked; the worktree goes", async () => {
  await fresh({ FAKE_REMOVE_REFUSE: "1" });
  const ws = await adapter().provisionWorkspace("rel");
  await adapter().releaseWorkspace(ws);
  assert.ok(!existsSync(ws.location), "the worktree is removed even when T3 keeps the project");
  const ws2 = await adapter({ releaseThreads: "delete" }).provisionWorkspace("rel2");
  await adapter({ releaseThreads: "delete" }).releaseWorkspace(ws2);
  const removes = (await calls()).filter((c) => c[0] === "project" && c[1] === "remove");
  assert.deepEqual(removes, [["project", "remove", ws.location], ["project", "remove", "--force", ws2.location]]);
});

test("cancel does nothing: the CLI cannot stop a thread, and the adapter says so in its guarantees", async () => {
  await fresh();
  await adapter().cancel({ adapterId: "t3", id: "x" });
  assert.equal(existsSync(join(fakeDir, "calls.log")), false, "no CLI call pretends to stop anything");
});
