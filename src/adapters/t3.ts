/**
 * The t3 adapter: every agent step is a T3 Code thread, so the work is
 * visible where the user works. A thread can be watched, messaged, and run on
 * any provider T3 has (`codex/gpt-6.1-sol` as readily as `sonnet`).
 *
 * Executor: the `t3` CLI against the running T3 server (checked on t3 v0.1.9):
 *   t3 project add [--title] <path>              register a worktree as a project
 *   t3 thread start [--title] [--provider --model] [--json] <project> -
 *   t3 thread show --messages 1 --json <thread>
 *   t3 thread list --project <path> --json
 *   t3 project remove [--force] <project>
 * There is no `--environment` on the thread commands, so a thread runs on the
 * machine whose server the CLI reaches, and no remote environment is offered.
 *
 * Workspace: percheron's own worktree, cut exactly as local-subagent cuts it
 * (`<stateDir>/worktrees/<key>` on the provider's branch and base), then
 * registered as a T3 project titled `<engagement> · <node>`. A thread started
 * on that project runs with its cwd in the worktree (spike, 2026-11-13: `pwd`
 * in a Haiku thread printed the worktree path). T3's own `--worktree/--branch`
 * is not used: the branch convention is the provider's, never the harness's.
 *
 * Deliverables are written to `<stateDir>/evidence/...` exactly as for
 * local-subagent. The spike confirmed a thread can write there: T3 starts
 * threads in `full-access` runtime mode on this host, which is also why
 * read-only below can only be a sweep.
 *
 * Guarantees (declared in `declared.ts`, kept here), and what is missing:
 *  - readOnly: SWEEP. `thread start` takes no runtime mode or tool list, so a
 *    write cannot be denied. The worktree's HEAD, `git status` and the content
 *    of every dirty file are snapshotted at dispatch; at collect, any change
 *    is quarantined under `<stateDir>/quarantine/<task>/`, the worktree is
 *    put back, and the task fails `read-only-write`.
 *  - workspaceConfinement: SWEEP. The main-checkout snapshot and sweep
 *    local-subagent has, with no deny rules in front of it (nothing to carry
 *    them).
 *  - budgetUsd, maxTurns: NONE. No flags for either, and `thread show` reports
 *    no spend: a task's `spend.usd` is left unknown, not zero.
 *  - deadline: SWEEP, by the controller. cancel: FALSE. The CLI has no stop
 *    command (the server's MCP surface has `t3_thread_interrupt`; the CLI
 *    does not expose it), so `cancel()` does nothing and says so by
 *    declaration; the controller abandons instead.
 *
 * Durability and idempotency as local-subagent: one record per task under
 * `<stateDir>/tasks/<id>/record.json`, keyed by the hash of the idempotency
 * key. The record is written BEFORE the thread is started; a controller that
 * dies in between finds the thread again by the task id in its title.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { access, copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Adapter, AdapterInfo, ExecResult, TaskRef, TaskRequest, TaskResult, TaskStatus, WorkspaceRef } from "../contracts/adapter.js";
import type { Artifact, ArtifactKind, ExitKind } from "../contracts/core.js";
import { agentPrompt, parseExitDeclaration } from "./headless.js";
import { checkoutStatus, sweepCheckout } from "./checkout-sweep.js";
import { t3Guarantees } from "./declared.js";

const execFileAsync = promisify(execFile);

/** Bare aliases a role binding may use, and the T3 provider instance and model slug each means. */
export const DEFAULT_T3_MODELS: Record<string, string> = {
  haiku: "claudeAgent/claude-haiku-5-5",
  sonnet: "claudeAgent/claude-sonnet-5-5",
  opus: "claudeAgent/claude-opus-5-5",
  fable: "claudeAgent/claude-fable-5-2",
};

export interface T3AdapterConfig {
  /** The target project repo (worktrees are cut from here). */
  repoRoot: string;
  /** Adapter state root; MUST be gitignored. Default: `<repoRoot>/.percheron`. */
  stateDir?: string;
  /** The engagement's name, for project and thread titles. */
  engagement: string;
  t3Bin?: string; // default "t3"
  /** Passed as `--base-dir` to every t3 command: a T3 data directory other than the default. */
  baseDir?: string;
  /** Model for roles that bind none: an alias or `<providerInstanceId>/<model>`. Unset: the project's default. */
  defaultModel?: string;
  /** Alias → `<providerInstanceId>/<model>`, merged over DEFAULT_T3_MODELS. A bare name not here goes to `claudeAgent`. */
  models?: Record<string, string>;
  maxConcurrentTasks?: number;
  /** Main-checkout sweep (default true). Off only for a repo you do not care about. */
  confine?: boolean;
  /**
   * On releaseWorkspace, `t3 project remove` refuses while the project has
   * threads. `keep` (default) leaves the project and its threads for whoever
   * looks into the node; `delete` passes `--force`, deleting the threads.
   */
  releaseThreads?: "keep" | "delete";
  /** How long a task with no thread id yet may wait before its launch is called lost. Default 120 s. */
  launchGraceMs?: number;
}

interface Snapshot {
  head: string;
  /** `XY path` lines, sorted. */
  status: string[];
  /** Paths that were dirty and present at dispatch, copied under `<taskDir>/snapshot/`. */
  saved: string[];
}

interface TaskRecord {
  id: string;
  idempotencyKey: string;
  title: string;
  role: string;
  readOnly: boolean;
  workspace: WorkspaceRef;
  produces: ArtifactKind[];
  artifactsDir: string;
  startedAt: string;
  provider?: string;
  model?: string;
  threadId?: string;
  link?: string;
  launchError?: string;
  /** The worktree at dispatch, for the read-only sweep. */
  workspaceSnapshot?: Snapshot;
  /** `git status` of the main checkout at dispatch. */
  mainSnapshot?: string[];
  result?: TaskResult;
}

/**
 * The parts of `t3 thread show --json` this adapter depends on (t3 v0.1.9):
 *
 *   { "thread": { "threadId", "title", "link",
 *                 "status": "idle" | "preparing" | "queued" | "starting" | "running" | "waiting"
 *                         | "completed" | "interrupted" | "failed" | "cancelled" | "rolled_back",
 *                 "latestRunId": string | null, "runCount": number,
 *                 "pendingRequestCount": number,          // > 0: waiting for an answer
 *                 "createdAt", "updatedAt" },             // ISO
 *     "messages": [ { "role": "user" | "assistant", "runId": string, "text": string } ] }
 *
 * `messages` holds the latest N (here 1), full text. Nothing in it reports
 * spend or turns. `t3 thread start --json` (no --wait) prints
 * `{ "threadId", "projectId", "runId" }`; `thread list --json` an array of
 * thread summaries with `threadId` and `title`.
 */
interface ThreadShow {
  thread: {
    threadId: string;
    title?: string;
    link?: string;
    status: string;
    latestRunId?: string | null;
    runCount?: number;
    pendingRequestCount?: number;
    createdAt?: string;
    updatedAt?: string;
  };
  messages: Array<{ role: string; runId?: string; text: string }>;
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** `<providerInstanceId>/<model>` or an alias → the `--provider/--model` pair. */
export function resolveT3Model(model: string, aliases: Record<string, string>): { provider: string; model: string } {
  const full = aliases[model] ?? model;
  const slash = full.indexOf("/");
  if (slash > 0) return { provider: full.slice(0, slash), model: full.slice(slash + 1) };
  return { provider: "claudeAgent", model: full };
}

/** `<engagement>/<node>/<step>/<gen>r<round>` (the controller's key) → its parts, best effort. */
function keyParts(key: string): { node?: string; step?: string; round?: string } {
  const parts = key.split("/");
  if (parts.length < 4) return {};
  return { node: parts.slice(1, -2).join("/"), step: parts[parts.length - 2] as string, round: parts[parts.length - 1] as string };
}

export class T3Adapter implements Adapter {
  private readonly cfg: T3AdapterConfig & { stateDir: string; t3Bin: string; confine: boolean };
  private readonly aliases: Record<string, string>;

  constructor(config: T3AdapterConfig) {
    this.cfg = {
      ...config,
      stateDir: config.stateDir ?? join(config.repoRoot, ".percheron"),
      t3Bin: config.t3Bin ?? "t3",
      confine: config.confine ?? true,
    };
    this.aliases = { ...DEFAULT_T3_MODELS, ...(config.models ?? {}) };
  }

  info(): AdapterInfo {
    return {
      id: "t3",
      version: "0.1.0",
      observation: ["poll"],
      workspaceKinds: ["worktree"],
      maxConcurrentTasks: this.cfg.maxConcurrentTasks ?? 4,
      guarantees: t3Guarantees({ confine: this.cfg.confine }),
    };
  }

  // ----- the CLI -----

  private async t3(args: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const full = [...args, ...(this.cfg.baseDir ? ["--base-dir", this.cfg.baseDir] : [])];
    return new Promise((resolve) => {
      const child = spawn(this.cfg.t3Bin, full, { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGTERM"), 60_000);
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ code: 127, stdout, stderr: stderr + err.message });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
      child.stdin.end(stdin ?? "");
    });
  }

  // ----- workspaces -----

  async provisionWorkspace(nodeKey: string, opts?: { branch?: string; base?: string }): Promise<WorkspaceRef> {
    const location = join(this.cfg.stateDir, "worktrees", nodeKey);
    if (!(await exists(location))) {
      await mkdir(join(this.cfg.stateDir, "worktrees"), { recursive: true });
      await execFileAsync("git", ["worktree", "add", location, "-b", opts?.branch ?? `impl/${nodeKey}`, opts?.base ?? "main"], {
        cwd: this.cfg.repoRoot,
      });
    }
    // Idempotent: T3 answers a second add with ProjectAlreadyExistsError.
    const added = await this.t3(["project", "add", "--title", `${this.cfg.engagement} · ${nodeKey}`, location]);
    if (added.code !== 0 && !/ProjectAlreadyExists|already exists/i.test(added.stderr + added.stdout)) {
      throw new Error(`t3: could not register ${location} as a T3 project: ${(added.stderr || added.stdout).trim().split("\n")[0]}`);
    }
    return { id: nodeKey, kind: "worktree", location };
  }

  async releaseWorkspace(ws: WorkspaceRef): Promise<void> {
    const location = ws.location || join(this.cfg.stateDir, "worktrees", ws.id);
    const force = this.cfg.releaseThreads === "delete" ? ["--force"] : [];
    // Refused while threads exist unless --force: the project then stays, with its threads.
    await this.t3(["project", "remove", ...force, location]);
    await execFileAsync("git", ["worktree", "remove", "--force", location], { cwd: this.cfg.repoRoot }).catch(() => {});
  }

  // ----- tasks -----

  async createTask(request: TaskRequest): Promise<TaskRef> {
    const id = sha256(request.idempotencyKey).slice(0, 16);
    const ref: TaskRef = { adapterId: "t3", id };
    if (await this.readRecord(id)) return ref;

    const taskDir = join(this.cfg.stateDir, "tasks", id);
    const artifactsDir = join(this.cfg.stateDir, "evidence", request.context.key, `${request.role}-${id.slice(0, 8)}`);
    await mkdir(taskDir, { recursive: true });
    await mkdir(artifactsDir, { recursive: true });

    const { node, step, round } = keyParts(request.idempotencyKey);
    // The task id in the title is how a controller that died mid-launch finds the thread.
    const title = `${this.cfg.engagement} · ${node ?? request.context.key} · ${step ?? request.role}${round ? ` ${round}` : ""} · ${id.slice(0, 8)}`;
    const modelName = request.model ?? this.cfg.defaultModel;
    const model = modelName ? resolveT3Model(modelName, this.aliases) : undefined;

    const record: TaskRecord = {
      id,
      idempotencyKey: request.idempotencyKey,
      title,
      role: request.role,
      readOnly: !!request.readOnly,
      workspace: request.workspace,
      produces: request.produces,
      artifactsDir,
      startedAt: new Date().toISOString(),
      ...(model ? { provider: model.provider, model: model.model } : {}),
      ...(request.readOnly ? { workspaceSnapshot: await this.snapshotWorkspace(request.workspace.location, taskDir) } : {}),
      ...(this.cfg.confine ? { mainSnapshot: await checkoutStatus(this.cfg.repoRoot, this.cfg.stateDir) } : {}),
    };
    await this.writeRecord(record);

    const started = await this.t3(
      ["thread", "start", "--title", title, ...(model ? ["--provider", model.provider, "--model", model.model] : []), "--json", request.workspace.location, "-"],
      agentPrompt(request, artifactsDir),
    );
    try {
      const out = JSON.parse(started.stdout) as { threadId?: string };
      if (started.code !== 0 || typeof out.threadId !== "string") throw new Error("no thread id");
      record.threadId = out.threadId;
    } catch {
      record.launchError = (started.stderr || started.stdout).trim().split("\n")[0] ?? `exit ${started.code}`;
    }
    await this.writeRecord(record);
    return ref;
  }

  async status(ref: TaskRef): Promise<TaskStatus> {
    const record = await this.readRecord(ref.id);
    if (!record) throw new Error(`t3: unknown task ${ref.id}`);
    if (record.result) return { state: "exited", result: record.result };

    if (!record.threadId) {
      const found = await this.findThread(record);
      if (found) {
        record.threadId = found;
        delete record.launchError;
        await this.writeRecord(record);
      } else if (record.launchError || Date.now() - Date.parse(record.startedAt) > (this.cfg.launchGraceMs ?? 120_000)) {
        // No thread, and none will appear: the launch failed or was lost. Failed, said plainly.
        return { state: "exited", result: await this.finalize(record, { exit: "failed", artifacts: [], spend: {}, violations: [`launch-failed: no T3 thread for this task${record.launchError ? `: ${record.launchError}` : ""}`] }) };
      } else return { state: "queued" };
    }

    const shown = await this.t3(["thread", "show", "--messages", "1", "--json", record.threadId]);
    let doc: ThreadShow;
    try {
      doc = JSON.parse(shown.stdout) as ThreadShow;
      if (shown.code !== 0 || !doc.thread) throw new Error();
    } catch {
      // The server did not answer: say running and ask again. A thread that
      // never answers again is the controller's deadline to catch.
      return { state: "running" };
    }
    const t = doc.thread;
    if (t.link && record.link !== t.link) {
      record.link = t.link;
      await this.writeRecord(record);
    }
    const waiting = (t.pendingRequestCount ?? 0) > 0 || t.status === "waiting";
    if (!waiting && ["preparing", "queued", "starting"].includes(t.status)) return { state: "queued" };
    if (!waiting && t.status === "running") return { state: "running" };
    if (!waiting && t.status === "idle" && !(t.runCount ?? 0)) return { state: "queued" };

    await writeFile(join(this.cfg.stateDir, "tasks", record.id, "thread.json"), JSON.stringify(doc, null, 2));
    const transcriptRef = t.link ?? join(this.cfg.stateDir, "tasks", record.id, "thread.json");
    const wallClockMs = t.createdAt && t.updatedAt ? Date.parse(t.updatedAt) - Date.parse(t.createdAt) : undefined;
    // T3 reports no spend: usd stays unknown, not zero.
    const spend = wallClockMs !== undefined && wallClockMs >= 0 ? { wallClockMs } : {};

    let exit: ExitKind;
    if (waiting) {
      // Waiting for an answer nobody here will give: blocked, with the thread as the pointer.
      exit = "blocked";
    } else if (t.status === "completed" || t.status === "idle") {
      const last = doc.messages.at(-1);
      const fromLatestRun = last?.role === "assistant" && (!t.latestRunId || !last.runId || last.runId === t.latestRunId);
      exit = (fromLatestRun ? parseExitDeclaration(last.text)?.exit : undefined) ?? "failed";
    } else {
      exit = "failed"; // failed, interrupted, cancelled, rolled_back
    }
    return { state: "exited", result: await this.finalize(record, { exit, artifacts: await this.artifacts(record), spend, transcriptRef }) };
  }

  /** The CLI cannot stop a thread (declared `cancel: false`); the controller never relies on this. */
  async cancel(_ref: TaskRef): Promise<void> {}

  /** A thread whose title carries this task's id, in the node's project. */
  private async findThread(record: TaskRecord): Promise<string | undefined> {
    const listed = await this.t3(["thread", "list", "--project", record.workspace.location, "--json"]);
    try {
      const threads = JSON.parse(listed.stdout) as Array<{ threadId: string; title?: string }>;
      return threads.find((th) => th.title === record.title)?.threadId;
    } catch {
      return undefined;
    }
  }

  private async artifacts(record: TaskRecord): Promise<Artifact[]> {
    const out: Artifact[] = [];
    for (const kind of record.produces) {
      const ref = join(record.artifactsDir, `${kind}.md`);
      try {
        out.push({ kind, ref, sha256: sha256(await readFile(ref)) });
      } catch {
        /* missing: the controller compares against `produces` and refuses */
      }
    }
    return out;
  }

  /** Both sweeps, then demote on any violation and persist. The single exit path. */
  private async finalize(record: TaskRecord, result: TaskResult): Promise<TaskResult> {
    const violations = [...(result.violations ?? [])];
    if (record.workspaceSnapshot) violations.push(...(await this.sweepWorkspace(record)));
    if (record.mainSnapshot) {
      violations.push(
        ...(await sweepCheckout({
          repoRoot: this.cfg.repoRoot,
          stateDir: this.cfg.stateDir,
          snapshot: record.mainSnapshot,
          taskId: record.id,
          workspace: record.workspace.location,
          concurrent: () => this.otherLiveTasks(record.id),
        })),
      );
    }
    const final: TaskResult = { ...result, ...(violations.length ? { exit: "failed" as ExitKind, violations } : {}) };
    record.result = final;
    await this.writeRecord(record);
    return final;
  }

  // ----- the read-only sweep -----

  private async git(cwd: string, args: string[]): Promise<string> {
    return (await execFileAsync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;
  }

  private async worktreeStatus(location: string): Promise<string[]> {
    const out = await this.git(location, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
    return out.split("\0").filter((l) => l.length > 3).sort();
  }

  /** HEAD, status, and a copy of every dirty file, so the worktree can be put back exactly. */
  private async snapshotWorkspace(location: string, taskDir: string): Promise<Snapshot> {
    const head = (await this.git(location, ["rev-parse", "HEAD"])).trim();
    const status = await this.worktreeStatus(location);
    const saved: string[] = [];
    for (const line of status) {
      const rel = line.slice(3);
      const abs = join(location, rel);
      if (!(await exists(abs))) continue;
      const dest = join(taskDir, "snapshot", rel);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(abs, dest);
      saved.push(rel);
    }
    return { head, status, saved };
  }

  private async sameContent(a: string, b: string): Promise<boolean> {
    try {
      const [x, y] = await Promise.all([readFile(a), readFile(b)]);
      return x.equals(y);
    } catch {
      return false;
    }
  }

  /**
   * A read-only task changed nothing, or it is undone here: commits it made
   * are taken off the branch (kept as a patch), and every path that differs
   * from the dispatch snapshot is quarantined and put back.
   */
  private async sweepWorkspace(record: TaskRecord): Promise<string[]> {
    const snap = record.workspaceSnapshot!;
    const loc = record.workspace.location;
    const taskDir = join(this.cfg.stateDir, "tasks", record.id);
    const qdir = join(this.cfg.stateDir, "quarantine", record.id, "workspace");
    const notes: string[] = [];

    const head = (await this.git(loc, ["rev-parse", "HEAD"]).catch(() => snap.head)).trim();
    if (head !== snap.head) {
      await mkdir(qdir, { recursive: true });
      const patch = await this.git(loc, ["format-patch", "--stdout", `${snap.head}..${head}`]).catch(() => "");
      await writeFile(join(qdir, "commits.patch"), patch);
      await this.git(loc, ["reset", "-q", "--mixed", snap.head]);
      notes.push(`moved HEAD from ${snap.head.slice(0, 12)} to ${head.slice(0, 12)} (reset; commits kept as commits.patch)`);
    }

    const before = new Map(snap.status.map((l) => [l.slice(3), l.slice(0, 2)]));
    const now = new Map((await this.worktreeStatus(loc)).map((l) => [l.slice(3), l.slice(0, 2)]));
    const changed: string[] = [];
    for (const rel of new Set([...before.keys(), ...now.keys()])) {
      if (!before.has(rel) || !now.has(rel)) { changed.push(rel); continue; }
      const wasSaved = snap.saved.includes(rel);
      const present = await exists(join(loc, rel));
      if (wasSaved !== present || (present && !(await this.sameContent(join(loc, rel), join(taskDir, "snapshot", rel))))) changed.push(rel);
    }
    for (const rel of changed.sort()) {
      const abs = join(loc, rel);
      if (await exists(abs)) {
        await mkdir(dirname(join(qdir, rel)), { recursive: true });
        await copyFile(abs, join(qdir, rel)).catch(() => {});
      }
      if (snap.saved.includes(rel)) {
        await mkdir(dirname(abs), { recursive: true });
        await copyFile(join(taskDir, "snapshot", rel), abs);
      } else if (before.has(rel)) {
        await rm(abs, { force: true }); // deleted at dispatch: deleted again
      } else {
        // Clean at dispatch: HEAD's version if it has one, else it is new and goes.
        const restored = await this.git(loc, ["restore", "--staged", "--worktree", `--source=${snap.head}`, "--", rel]).then(() => true, () => false);
        if (!restored || !(await this.worktreeStatus(loc)).every((l) => l.slice(3) !== rel)) {
          await this.git(loc, ["rm", "-q", "--cached", "--ignore-unmatch", "--", rel]).catch(() => "");
          await rm(abs, { force: true });
        }
      }
    }
    if (changed.length) notes.push(`${changed.length} path(s) changed: ${changed.join(", ")}`);
    if (!notes.length) return [];
    return [`read-only-write: a read-only task changed its workspace ${loc}: ${notes.join("; ")}; quarantined to ${qdir}, workspace restored`];
  }

  private async otherLiveTasks(exceptId: string): Promise<string[]> {
    let ids: string[] = [];
    try {
      ids = await readdir(join(this.cfg.stateDir, "tasks"));
    } catch {
      return [];
    }
    const live: string[] = [];
    for (const id of ids) {
      if (id === exceptId) continue;
      const r = await this.readRecord(id);
      if (r && !r.result) live.push(id);
    }
    return live;
  }

  // ----- checks, evidence -----

  /** Check steps run here, in the worktree, as for local-subagent. */
  async exec(ws: WorkspaceRef, command: string[], opts?: { timeoutMs?: number }): Promise<ExecResult> {
    const [bin, ...rest] = command;
    if (!bin) throw new Error("t3: exec needs a command");
    const started = Date.now();
    const pending = execFileAsync(bin, rest, { cwd: ws.location, timeout: opts?.timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    const child = pending.child;
    this.execChildren.add(child);
    try {
      const { stdout, stderr } = await pending;
      return { exitCode: 0, stdout, stderr, durationMs: Date.now() - started };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { exitCode: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "", durationMs: Date.now() - started };
    } finally {
      this.execChildren.delete(child);
    }
  }

  private readonly execChildren = new Set<ChildProcess>();

  /** End running check commands. Threads belong to T3 and are left alone. */
  async shutdown(): Promise<void> {
    for (const child of this.execChildren) {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }
    this.execChildren.clear();
  }

  async recordEvidence(nodeKey: string, name: string, content: string): Promise<string> {
    const dir = join(this.cfg.stateDir, "evidence", nodeKey, "checks");
    await mkdir(dir, { recursive: true });
    const file = join(dir, name.replace(/[^\w.-]/g, "_"));
    await writeFile(file, content);
    return file;
  }

  // ----- records -----

  private recordPath(id: string): string {
    return join(this.cfg.stateDir, "tasks", id, "record.json");
  }

  private async readRecord(id: string): Promise<TaskRecord | null> {
    try {
      return JSON.parse(await readFile(this.recordPath(id), "utf8")) as TaskRecord;
    } catch {
      return null;
    }
  }

  private async writeRecord(record: TaskRecord): Promise<void> {
    await mkdir(join(this.cfg.stateDir, "tasks", record.id), { recursive: true });
    await writeFile(this.recordPath(record.id), JSON.stringify(record, null, 2));
  }
}
