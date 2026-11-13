/**
 * The t3 adapter: an engagement is one T3 Code project, a slice (a node) is
 * one thread in it, and the slice's verification runs as subagents of that
 * thread, the way T3 itself delegates. The user watches and messages the
 * slice where they work, on any provider T3 has.
 *
 * Executor: the `t3` CLI against the running T3 server (checked on t3 v0.1.9):
 *   t3 project add [--title] <repoRoot>                     the engagement's project, once
 *   t3 thread start --worktree <base> --branch <b> [--provider --model] --json <repoRoot> -
 *   t3 thread send --json <thread> -
 *   t3 thread show --messages N --json <thread>
 *   t3 thread list --project <repoRoot> --json
 *
 * Shape of a slice:
 *  - The node's first WRITING step starts the slice thread, in a T3 worktree
 *    on the branch and base the provider names (`--worktree <base> --branch
 *    <branch>`). That worktree is the node's workspace: check steps and both
 *    sweeps run there. Every later writing step (a retry, the next round, a
 *    reopen) is a `thread send` to the same thread, so the implementer keeps
 *    its context across rounds.
 *  - A READ-ONLY step (review, critique, judge) is a child of the slice
 *    thread. The CLI cannot create a child, so the slice agent is sent one
 *    relay instruction: call `delegate_task` with exactly this task, title and
 *    model, wait for it, settle the child, and reply with the child's id. T3
 *    gives the child only its task, no parent history: a fresh context. The
 *    brief itself is a file the controller wrote; the task text only points
 *    at it. The controller then follows the child directly.
 *
 *    The relay WAITS (`mode: "wait"`) rather than firing and forgetting. An
 *    async child's completion wakes the slice agent for an unprompted turn
 *    of its own, full-access, in the worktree under review, that no step
 *    owns; and the child stays unacknowledged in T3, shown as live work of
 *    the slice. Waiting folds the result into the relay turn: T3 marks it
 *    acknowledged, the agent settles the child, and no turn runs that the
 *    controller did not send. The cost: the slice thread runs one turn at a
 *    time, so parallel members' children run one after another, each one's
 *    clock running from its dispatch.
 *
 * Delegation is relayed by an agent, so a faithful relay is a request; this
 * adapter makes it a guarantee by sweep. Before the child's result counts, it
 * checks, from `thread show` on the child: its parent is this slice thread
 * and it is a subagent; it was created after the dispatch; its first message
 * ends with exactly the task given; its provider and model are the role's;
 * the brief file is unchanged. Any miss fails the step with
 * `delegation-mismatch`, so the implementer cannot frame its own review.
 *
 * Guarantees (declared in `declared.ts`, kept here):
 *  - readOnly: SWEEP. T3 has no read-only mode (`runtimeMode` only pauses for
 *    approval), so writes cannot be denied. The worktree's HEAD, status and
 *    dirty files are snapshotted at dispatch; at collect any change, by the
 *    child or by the relaying slice agent, is quarantined, undone, and the
 *    step fails `read-only-write`.
 *  - workspaceConfinement: SWEEP. The project root (the main checkout) is
 *    snapshotted and swept as local-subagent sweeps it, with no deny rules in
 *    front (nothing carries them).
 *  - budgetUsd, maxTurns: NONE. No flags; `thread show` reports no spend, so
 *    `spend.usd` is left unknown, not zero.
 *  - deadline: SWEEP, by the controller. cancel: FALSE (no stop command).
 *    A retry after a timeout is a send, which T3 queues behind the hung
 *    turn: it does not run beside it in the same worktree.
 *
 * A writing step can only run on the slice thread's model: `thread send`
 * takes no model. A writing role bound to another model fails at dispatch
 * with `model-mismatch` rather than silently running on the wrong one.
 *
 * Durability: a record per task under `<stateDir>/tasks/<id>/record.json`
 * (keyed by the hash of the idempotency key, written before anything is sent)
 * and one per slice under `<stateDir>/t3-slices/<node>.json`. A fresh adapter
 * resumes from both. A lost `thread start` response is recovered by the
 * slice's title; a lost `send` response is reported as a failed launch.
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
  /** The target repository: the engagement's T3 project, and the main checkout swept for escapes. */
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
  /** How long a dispatch with no run to follow may wait before it is called lost. Default 120 s. */
  launchGraceMs?: number;
}

interface Snapshot {
  head: string;
  /** `XY path` lines, sorted. */
  status: string[];
  /** Paths that were dirty and present at dispatch, copied under `<taskDir>/snapshot/`. */
  saved: string[];
}

/** One node's thread. */
interface SliceRecord {
  nodeKey: string;
  title: string;
  branch: string;
  base: string;
  threadId?: string;
  /** Provider and model the thread was started on: every send runs on them. */
  provider?: string;
  model?: string;
  /** The T3 worktree, once the thread exists. */
  worktreePath?: string;
  link?: string;
}

/** What a read-only step's child must turn out to be. */
/** How long a relay waits for its child when the step has no deadline. */
const RELAY_WAIT_MS = 3_600_000;

interface Delegation {
  task: string;
  title: string;
  briefFile: string;
  briefSha: string;
  provider?: string;
  model?: string;
  childThreadId?: string;
  /** Set once the child has been checked against the above. */
  verified?: boolean;
  mismatch?: string;
}

interface TaskRecord {
  id: string;
  idempotencyKey: string;
  nodeKey: string;
  role: string;
  /** `turn`: a run of the slice thread. `delegated`: a child of it. */
  kind: "turn" | "delegated";
  produces: ArtifactKind[];
  artifactsDir: string;
  startedAt: string;
  sliceThreadId?: string;
  /** The slice-thread run this task follows: the work itself (turn) or the relay (delegated). */
  runId?: string;
  delegation?: Delegation;
  launchError?: string;
  workspaceSnapshot?: Snapshot;
  mainSnapshot?: string[];
  result?: TaskResult;
}

/**
 * The parts of `t3 thread show --json` this adapter depends on (t3 v0.1.9):
 *
 *   { "thread": { "threadId", "link",
 *                 "status": "idle" | "preparing" | "queued" | "starting" | "running" | "waiting"
 *                         | "completed" | "interrupted" | "failed" | "cancelled" | "rolled_back",
 *                 "latestRunId", "runCount", "pendingRequestCount",   // > 0: waiting for an answer
 *                 "providerInstanceId", "model", "worktreePath", "branch",
 *                 "parentThreadId", "relationshipToParent",           // "subagent" on a delegated child
 *                 "createdAt", "updatedAt" },
 *     "messages": [ { "role": "user" | "assistant", "runId", "text" } ] }   // latest N, full text
 *
 * A delegated child's first user message is T3's role line, a blank line,
 * then the task verbatim. `thread start --json` prints `{ threadId, projectId,
 * runId }`; `thread send --json` prints `{ threadId, runId, status, delivery }`;
 * `thread list --json` an array of `{ threadId, title }`. Nothing reports
 * spend or turns.
 */
export interface ShownThread {
  threadId: string;
  link?: string;
  status: string;
  latestRunId?: string | null;
  runCount?: number;
  /** Set by T3 once the thread is settled (done, out of the active list). */
  settled?: boolean;
  pendingRequestCount?: number;
  providerInstanceId?: string;
  model?: string;
  worktreePath?: string | null;
  parentThreadId?: string | null;
  relationshipToParent?: string | null;
  createdAt?: string;
  updatedAt?: string;
}
export interface ThreadShow {
  thread: ShownThread;
  messages: Array<{ role: string; runId?: string; text: string }>;
}

/** Where one run of a thread stands. */
type RunState =
  | { state: "pending" }
  | { state: "blocked" }
  | { state: "ended"; status: string; reply?: string };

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
function keyParts(key: string): { step?: string; round?: string } {
  const parts = key.split("/");
  if (parts.length < 4) return {};
  return { step: parts[parts.length - 2] as string, round: parts[parts.length - 1] as string };
}

/**
 * What is wrong with a reported child, judged from `thread show` on it: it
 * must be a subagent of the slice thread, created after the dispatch, given
 * exactly the task (T3 puts its role line before it), on the role's model.
 */
export function delegationProblems(
  expected: { sliceThreadId: string; dispatchedAt: string; task: string; provider?: string; model?: string },
  child: ThreadShow,
): string[] {
  const t = child.thread;
  const problems: string[] = [];
  if (t.parentThreadId !== expected.sliceThreadId || t.relationshipToParent !== "subagent") {
    problems.push(`it is not a subagent of the slice thread ${expected.sliceThreadId} (parent ${t.parentThreadId ?? "none"}, ${t.relationshipToParent ?? "no relationship"})`);
  }
  if (t.createdAt && Date.parse(t.createdAt) < Date.parse(expected.dispatchedAt)) problems.push(`it was created at ${t.createdAt}, before this step was dispatched`);
  const first = child.messages.find((m) => m.role === "user");
  if (!first || !first.text.trimEnd().endsWith(expected.task)) problems.push("its first message is not the task it was to be given, verbatim");
  if (expected.provider && expected.model && (t.providerInstanceId !== expected.provider || t.model !== expected.model)) {
    problems.push(`it runs ${t.providerInstanceId}/${t.model}, not ${expected.provider}/${expected.model}`);
  }
  return problems;
}

/**
 * What the slice agent is asked to do for a read-only step: delegate it,
 * unchanged, wait for it, settle it, and report the child. The wait is
 * bounded by the step's deadline (an hour without one); past it the relay
 * ends, the child runs on, and the controller follows the child itself.
 */
export function relayInstruction(d: Pick<Delegation, "task" | "title" | "provider" | "model">, step: string, timeoutMs?: number): string {
  const args = {
    task: d.task,
    title: d.title,
    role: "review",
    mode: "wait",
    timeoutMs: timeoutMs ?? RELAY_WAIT_MS,
    isolation: "shared",
    ...(d.provider && d.model ? { target: { providerInstanceId: d.provider, model: d.model } } : {}),
  };
  return [
    `percheron: step "${step}" verifies this slice. Do not do it yourself, do not act on its result, and do not change any file.`,
    "Call the delegate_task tool once, with exactly these arguments (the task text verbatim):",
    JSON.stringify(args, null, 2),
    'When it returns, call the t3_thread_organize tool with {"action": "settle", "threadId": "<the child\'s thread id>"}.',
    "Then reply with only this JSON, filled in from what delegate_task returned:",
    '{"childThreadId":"<childThreadId>"}',
  ].join("\n");
}

/** The last JSON object in `text` carrying a string `childThreadId`. */
export function parseChildReport(text: string): string | undefined {
  for (let at = text.lastIndexOf('"childThreadId"'); at >= 0; at = at > 0 ? text.lastIndexOf('"childThreadId"', at - 1) : -1) {
    const start = text.lastIndexOf("{", at);
    for (let end = text.indexOf("}", at); start >= 0 && end >= 0; end = text.indexOf("}", end + 1)) {
      try {
        const v = (JSON.parse(text.slice(start, end + 1)) as { childThreadId?: unknown }).childThreadId;
        if (typeof v === "string" && v) return v;
        break;
      } catch {
        /* not closed yet */
      }
    }
  }
  return undefined;
}

export class T3Adapter implements Adapter {
  private readonly cfg: T3AdapterConfig & { stateDir: string; t3Bin: string; confine: boolean };
  private readonly aliases: Record<string, string>;
  private projectReady = false;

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
      version: "0.2.0",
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
      // A CLI that exits without reading its input (an early error) must not take the controller down with EPIPE.
      child.stdin.on("error", () => {});
      child.stdin.end(stdin ?? "");
    });
  }

  private firstLine(r: { stdout: string; stderr: string; code: number }): string {
    return (r.stderr || r.stdout).trim().split("\n")[0] || `exit ${r.code}`;
  }

  private async show(threadId: string, messages: number): Promise<ThreadShow | null> {
    const r = await this.t3(["thread", "show", "--messages", String(messages), "--json", threadId]);
    try {
      const doc = JSON.parse(r.stdout) as ThreadShow;
      return r.code === 0 && doc.thread ? doc : null;
    } catch {
      return null;
    }
  }

  /** The engagement's project is the repository. Idempotent: T3 answers a second add with ProjectAlreadyExistsError. */
  private async ensureProject(): Promise<void> {
    if (this.projectReady) return;
    const added = await this.t3(["project", "add", "--title", this.cfg.engagement, this.cfg.repoRoot]);
    if (added.code !== 0 && !/ProjectAlreadyExists|already exists/i.test(added.stderr + added.stdout)) {
      throw new Error(`t3: could not register ${this.cfg.repoRoot} as a T3 project: ${this.firstLine(added)}`);
    }
    this.projectReady = true;
  }

  // ----- slices -----

  private slicePath(nodeKey: string): string {
    return join(this.cfg.stateDir, "t3-slices", `${nodeKey.replace(/[^\w.-]/g, "_")}.json`);
  }

  private async readSlice(nodeKey: string): Promise<SliceRecord | null> {
    try {
      return JSON.parse(await readFile(this.slicePath(nodeKey), "utf8")) as SliceRecord;
    } catch {
      return null;
    }
  }

  private async writeSlice(slice: SliceRecord): Promise<void> {
    await mkdir(dirname(this.slicePath(slice.nodeKey)), { recursive: true });
    await writeFile(this.slicePath(slice.nodeKey), JSON.stringify(slice, null, 2));
  }

  /** Fill in a slice's thread id (lost start response) and worktree path, from T3. */
  private async completeSlice(slice: SliceRecord): Promise<SliceRecord> {
    if (!slice.threadId) {
      const listed = await this.t3(["thread", "list", "--project", this.cfg.repoRoot, "--json"]);
      try {
        const found = (JSON.parse(listed.stdout) as Array<{ threadId: string; title?: string }>).find((t) => t.title === slice.title);
        if (found) slice.threadId = found.threadId;
      } catch {
        /* not yet */
      }
    }
    if (slice.threadId && !slice.worktreePath) {
      const doc = await this.show(slice.threadId, 1);
      if (doc?.thread.worktreePath) {
        slice.worktreePath = doc.thread.worktreePath;
        if (doc.thread.link) slice.link = doc.thread.link;
        if (!slice.provider && doc.thread.providerInstanceId) slice.provider = doc.thread.providerInstanceId;
        if (!slice.model && doc.thread.model) slice.model = doc.thread.model;
      }
    }
    if (slice.threadId) await this.writeSlice(slice);
    return slice;
  }

  /**
   * The node's workspace is its slice thread's T3 worktree. Before the slice
   * thread exists there is none yet: the ref then has an empty location, and
   * the first writing step creates it on the branch and base given here.
   */
  async provisionWorkspace(nodeKey: string, opts?: { branch?: string; base?: string }): Promise<WorkspaceRef> {
    await this.ensureProject();
    let slice = await this.readSlice(nodeKey);
    if (!slice) {
      slice = { nodeKey, title: `${this.cfg.engagement} · ${nodeKey}`, branch: opts?.branch ?? `impl/${nodeKey}`, base: opts?.base ?? "main" };
      await this.writeSlice(slice);
    } else if (!slice.worktreePath) {
      slice = await this.completeSlice(slice);
    }
    return { id: nodeKey, kind: "worktree", location: slice.worktreePath ?? "" };
  }

  /** The worktree goes; the thread and its subagents stay in the project, for whoever looks into the node. */
  async releaseWorkspace(ws: WorkspaceRef): Promise<void> {
    const slice = await this.readSlice(ws.id);
    const location = slice?.worktreePath || ws.location;
    if (location) await execFileAsync("git", ["worktree", "remove", "--force", location], { cwd: this.cfg.repoRoot }).catch(() => {});
    await rm(this.slicePath(ws.id), { force: true });
  }

  /** The workspace path of a node, or an error a person can act on. */
  private async location(ws: WorkspaceRef): Promise<string> {
    if (ws.location) return ws.location;
    const slice = await this.readSlice(ws.id);
    const done = slice && (slice.worktreePath ? slice : await this.completeSlice(slice));
    if (done?.worktreePath) return done.worktreePath;
    throw new Error(`t3: node ${ws.id} has no workspace yet: its slice thread starts with its first writing agent step, so that must be the node's first step`);
  }

  // ----- tasks -----

  async createTask(request: TaskRequest): Promise<TaskRef> {
    const id = sha256(request.idempotencyKey).slice(0, 16);
    const ref: TaskRef = { adapterId: "t3", id };
    if (await this.readRecord(id)) return ref;

    const nodeKey = request.context.key;
    const taskDir = join(this.cfg.stateDir, "tasks", id);
    const artifactsDir = join(this.cfg.stateDir, "evidence", nodeKey, `${request.role}-${id.slice(0, 8)}`);
    await mkdir(taskDir, { recursive: true });
    await mkdir(artifactsDir, { recursive: true });
    await this.ensureProject();
    let slice = (await this.readSlice(nodeKey)) ?? { nodeKey, title: `${this.cfg.engagement} · ${nodeKey}`, branch: `impl/${nodeKey}`, base: "main" };
    if (!slice.threadId || !slice.worktreePath) slice = await this.completeSlice(slice);

    const modelName = request.model ?? this.cfg.defaultModel;
    const model = modelName ? resolveT3Model(modelName, this.aliases) : undefined;
    const record: TaskRecord = {
      id,
      idempotencyKey: request.idempotencyKey,
      nodeKey,
      role: request.role,
      kind: request.readOnly ? "delegated" : "turn",
      produces: request.produces,
      artifactsDir,
      startedAt: new Date().toISOString(),
      ...(slice.threadId ? { sliceThreadId: slice.threadId } : {}),
      ...(this.cfg.confine ? { mainSnapshot: await checkoutStatus(this.cfg.repoRoot, this.cfg.stateDir) } : {}),
    };
    const fail = async (violation: string): Promise<TaskRef> => {
      record.result = { exit: "failed", artifacts: [], spend: {}, violations: [violation] };
      await this.writeRecord(record);
      return ref;
    };

    if (record.kind === "turn") {
      const prompt = agentPrompt(request, artifactsDir);
      if (!slice.threadId) {
        // The slice starts here: a thread in its own T3 worktree, on the provider's branch and base.
        await this.writeRecord(record);
        const started = await this.t3(
          ["thread", "start", "--title", slice.title, ...(model ? ["--provider", model.provider, "--model", model.model] : []), "--worktree", slice.base, "--branch", slice.branch, "--json", this.cfg.repoRoot, "-"],
          prompt,
        );
        try {
          const out = JSON.parse(started.stdout) as { threadId?: string; runId?: string | null };
          if (started.code !== 0 || typeof out.threadId !== "string") throw new Error();
          slice.threadId = out.threadId;
          if (out.runId) record.runId = out.runId;
        } catch {
          record.launchError = this.firstLine(started);
        }
        if (model) Object.assign(slice, { provider: model.provider, model: model.model });
        await this.writeSlice(slice);
        if (slice.threadId) record.sliceThreadId = slice.threadId;
        await this.writeRecord(record);
        return ref;
      }
      // A later writing step is a turn of the same thread, on the thread's own model.
      if (model && slice.model && (model.provider !== slice.provider || model.model !== slice.model)) {
        return fail(`model-mismatch: role ${request.role} binds ${model.provider}/${model.model}, but the slice thread runs ${slice.provider}/${slice.model}, and a turn of a thread cannot change its model`);
      }
      await this.writeRecord(record);
      await this.send(record, slice.threadId, prompt);
      return ref;
    }

    // Read-only: a child of the slice thread, relayed by the slice agent.
    if (!slice.threadId || !slice.worktreePath) {
      return fail(`no-slice-thread: read-only step for ${nodeKey} dispatched before the node's slice thread exists; on t3 a node's first agent step must be a writing step`);
    }
    record.workspaceSnapshot = await this.snapshotWorkspace(slice.worktreePath, taskDir);
    const brief = agentPrompt(request, artifactsDir);
    const briefFile = join(taskDir, "brief.md");
    await writeFile(briefFile, brief);
    const { step, round } = keyParts(request.idempotencyKey);
    const title = `${this.cfg.engagement} · ${nodeKey} · ${step ?? request.role}${round ? ` ${round}` : ""} · ${id.slice(0, 8)}`;
    const task = `Read the file ${briefFile} and follow it exactly. It is your whole assignment.`;
    record.delegation = {
      task, title, briefFile, briefSha: sha256(brief),
      ...(model ? { provider: model.provider, model: model.model } : {}),
    };
    await this.writeRecord(record);
    await this.send(record, slice.threadId, relayInstruction(record.delegation, step ?? request.role, request.limits?.timeoutMs));
    return ref;
  }

  private async send(record: TaskRecord, threadId: string, message: string): Promise<void> {
    const sent = await this.t3(["thread", "send", "--json", threadId, "-"], message);
    try {
      const out = JSON.parse(sent.stdout) as { runId?: string };
      if (sent.code !== 0 || typeof out.runId !== "string") throw new Error();
      record.runId = out.runId;
    } catch {
      record.launchError = this.firstLine(sent);
    }
    await this.writeRecord(record);
  }

  /** Where one run of a thread stands, from enough of its latest messages to find the run's reply. */
  private runState(doc: ThreadShow, runId: string | undefined): RunState {
    const t = doc.thread;
    const latest = !runId || t.latestRunId === runId;
    const reply = [...doc.messages].reverse().find((m) => m.role === "assistant" && (!runId || m.runId === runId));
    if (latest) {
      // Blocked means a question or approval is open. A "waiting" thread with
      // none open has been seen in passing between turns, so it is not taken
      // for one; a thread that stays there is the controller's deadline to catch.
      if ((t.pendingRequestCount ?? 0) > 0) return { state: "blocked" };
      if (["preparing", "queued", "starting", "running", "waiting"].includes(t.status)) return { state: "pending" };
      if (t.status === "idle" && !(t.runCount ?? 0)) return { state: "pending" };
      return { state: "ended", status: t.status === "idle" ? "completed" : t.status, ...(reply ? { reply: reply.text } : {}) };
    }
    // A later run exists: ours ended if it left a reply; otherwise it is still queued behind another.
    return reply ? { state: "ended", status: "completed", reply: reply.text } : { state: "pending" };
  }

  async status(ref: TaskRef): Promise<TaskStatus> {
    const record = await this.readRecord(ref.id);
    if (!record) throw new Error(`t3: unknown task ${ref.id}`);
    if (record.result) return { state: "exited", result: record.result };

    if (!record.runId) {
      // A start whose response was lost is found again by the slice's title; its run is the thread's first.
      if (!record.sliceThreadId && record.kind === "turn") {
        const slice = await this.readSlice(record.nodeKey);
        if (slice) {
          const done = await this.completeSlice(slice);
          if (done.threadId) {
            record.sliceThreadId = done.threadId;
            delete record.launchError;
            const doc = await this.show(done.threadId, 1);
            if (doc?.thread.latestRunId) record.runId = doc.thread.latestRunId;
            await this.writeRecord(record);
          }
        }
      }
      if (!record.runId) {
        if (record.launchError || Date.now() - Date.parse(record.startedAt) > (this.cfg.launchGraceMs ?? 120_000)) {
          return this.exit(record, { exit: "failed", artifacts: [], spend: {}, violations: [`launch-failed: no T3 run for this task${record.launchError ? `: ${record.launchError}` : ""}`] });
        }
        return { state: "queued" };
      }
    }

    const slice = await this.show(record.sliceThreadId!, 40);
    // The server did not answer: running, ask again. A thread that never answers is the controller's deadline to catch.
    if (!slice) return { state: "running" };
    const run = this.runState(slice, record.runId);
    if (run.state === "pending") return { state: "running" };
    if (run.state === "blocked") return this.exit(record, { exit: "blocked", artifacts: [], spend: {}, ...(slice.thread.link ? { transcriptRef: slice.thread.link } : {}) });

    if (record.kind === "turn") {
      await writeFile(join(this.cfg.stateDir, "tasks", record.id, "thread.json"), JSON.stringify(slice, null, 2));
      const exit = run.status === "completed" ? (parseExitDeclaration(run.reply ?? "")?.exit ?? "failed") : "failed";
      return this.exit(record, { exit, artifacts: await this.artifacts(record), spend: {}, ...(slice.thread.link ? { transcriptRef: slice.thread.link } : {}) });
    }

    // Delegated: the relay has ended. Find the child, check it, then follow it.
    const d = record.delegation!;
    if (!d.childThreadId) {
      const child = run.status === "completed" ? parseChildReport(run.reply ?? "") : undefined;
      if (!child) {
        return this.exit(record, { exit: "failed", artifacts: [], spend: {}, ...(slice.thread.link ? { transcriptRef: slice.thread.link } : {}), violations: [`delegation-missing: the slice thread's relay turn ended ${run.status} without reporting a child for this step`] });
      }
      d.childThreadId = child;
      await this.writeRecord(record);
    }
    const child = await this.show(d.childThreadId, 50);
    if (!child) {
      if (!d.verified && Date.now() - Date.parse(record.startedAt) > (this.cfg.launchGraceMs ?? 120_000)) {
        return this.exit(record, { exit: "failed", artifacts: [], spend: {}, violations: [`delegation-mismatch: the reported child ${d.childThreadId} cannot be read from T3`] });
      }
      return { state: "running" };
    }
    if (!d.verified && !d.mismatch) {
      const why = await this.checkDelegation(record, child);
      if (why) d.mismatch = why;
      else d.verified = true;
      await this.writeRecord(record);
    }
    const childRun = this.runState(child, child.thread.latestRunId ?? undefined);
    if (childRun.state === "pending") return { state: "running" };
    await writeFile(join(this.cfg.stateDir, "tasks", record.id, "thread.json"), JSON.stringify(child, null, 2));
    const t = child.thread;
    const wallClockMs = t.createdAt && t.updatedAt ? Date.parse(t.updatedAt) - Date.parse(t.createdAt) : undefined;
    const exit: ExitKind =
      childRun.state === "blocked" ? "blocked" : childRun.status === "completed" ? (parseExitDeclaration(childRun.reply ?? "")?.exit ?? "failed") : "failed";
    return this.exit(record, {
      exit,
      artifacts: await this.artifacts(record),
      // T3 reports no spend: usd stays unknown, not zero.
      spend: wallClockMs !== undefined && wallClockMs >= 0 ? { wallClockMs } : {},
      ...(t.link ? { transcriptRef: t.link } : {}),
      ...(d.mismatch ? { violations: [d.mismatch] } : {}),
    });
  }

  /** The child is the one asked for, or the reason it is not. */
  private async checkDelegation(record: TaskRecord, child: ThreadShow): Promise<string | undefined> {
    const d = record.delegation!;
    const problems = delegationProblems(
      { sliceThreadId: record.sliceThreadId!, dispatchedAt: record.startedAt, task: d.task, ...(d.provider && d.model ? { provider: d.provider, model: d.model } : {}) },
      child,
    );
    const brief = await readFile(d.briefFile).catch(() => null);
    if (!brief || sha256(brief) !== d.briefSha) problems.push(`its brief ${d.briefFile} was changed`);
    return problems.length ? `delegation-mismatch: child ${d.childThreadId}: ${problems.join("; ")}` : undefined;
  }

  /** Sweep, demote on any violation, persist: the single exit path. */
  private async exit(record: TaskRecord, result: TaskResult): Promise<TaskStatus> {
    const violations = [...(result.violations ?? [])];
    if (record.workspaceSnapshot) violations.push(...(await this.sweepWorkspace(record)));
    if (record.mainSnapshot) {
      violations.push(
        ...(await sweepCheckout({
          repoRoot: this.cfg.repoRoot,
          stateDir: this.cfg.stateDir,
          snapshot: record.mainSnapshot,
          taskId: record.id,
          workspace: (await this.readSlice(record.nodeKey))?.worktreePath ?? `the slice of ${record.nodeKey}`,
          concurrent: () => this.otherLiveTasks(record.id),
        })),
      );
    }
    const final: TaskResult = { ...result, ...(violations.length ? { exit: "failed" as ExitKind, violations } : {}) };
    record.result = final;
    await this.writeRecord(record);
    return { state: "exited", result: final };
  }

  /** The CLI cannot stop a thread (declared `cancel: false`); the controller never relies on this. */
  async cancel(_ref: TaskRef): Promise<void> {}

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
   * A read-only step changed nothing, or it is undone here: commits are taken
   * off the branch (kept as a patch), and every path that differs from the
   * dispatch snapshot is quarantined and put back.
   */
  private async sweepWorkspace(record: TaskRecord): Promise<string[]> {
    const snap = record.workspaceSnapshot!;
    const loc = (await this.readSlice(record.nodeKey))?.worktreePath;
    if (!loc) return [];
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
    // Parallel verifications share the slice's worktree: a change is attributed to the first one collected.
    const shared = await this.otherLiveTasks(record.id, record.nodeKey);
    const attribution = shared.length ? ` (tasks ${shared.join(", ")} were live in this worktree at the same time; the change is attributed to the first task collected)` : "";
    return [`read-only-write: the workspace ${loc} changed during a read-only step: ${notes.join("; ")}; quarantined to ${qdir}, workspace restored${attribution}`];
  }

  /** Tasks not yet collected, other than this one; on one node only, when it is given. */
  private async otherLiveTasks(exceptId: string, nodeKey?: string): Promise<string[]> {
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
      if (r && !r.result && (!nodeKey || r.nodeKey === nodeKey)) live.push(id);
    }
    return live;
  }

  // ----- checks, evidence -----

  /** Check steps run here, in the slice's worktree, as for local-subagent. */
  async exec(ws: WorkspaceRef, command: string[], opts?: { timeoutMs?: number }): Promise<ExecResult> {
    const [bin, ...rest] = command;
    if (!bin) throw new Error("t3: exec needs a command");
    const cwd = await this.location(ws);
    const started = Date.now();
    const pending = execFileAsync(bin, rest, { cwd, timeout: opts?.timeoutMs, maxBuffer: 16 * 1024 * 1024 });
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
