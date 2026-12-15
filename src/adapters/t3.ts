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
 *    controller did not send. Settling is REQUESTED, not guaranteed: it is
 *    a tool call the relaying agent makes (the CLI has none), an agent may
 *    skip it, and nothing here reads `settled` or depends on it; an
 *    unsettled child only shows as live work in T3. The cost: the slice thread runs one turn at a
 *    time, so parallel members' children run one after another, each one's
 *    clock running from its dispatch.
 *
 * Delegation is relayed by an agent, so a faithful relay is a request; this
 * adapter makes it a guarantee by sweep. Before the child's result counts, it
 * checks, from `thread show` on the child: its parent is this slice thread
 * and it is a subagent; it was created after the dispatch; its first message
 * is, character for character, T3's line for the `review` role, a blank line
 * and the task given; its provider and model are the role's; the brief file
 * is unchanged, when the child is first seen and again when it has finished.
 * Any miss fails the step with `delegation-mismatch`, so the implementer
 * cannot frame its own review. The first message's hash is kept on the
 * record once checked, so nothing later depends on reading it again.
 * RESIDUAL RISK, not caught: the slice agent has full access to this
 * machine, so it can change the brief after the first hash check and put it
 * back before the last. Both checks pass, and the child read something else.
 * A harness that could create the child itself, or hand it the brief as the
 * task text, would close this; T3's CLI offers neither.
 *
 * Guarantees (declared in `declared.ts`, kept here):
 *  - readOnly: SWEEP. T3 has no read-only mode (`runtimeMode` only pauses for
 *    approval), so writes cannot be denied. The worktree's HEAD, status and
 *    dirty files are snapshotted at dispatch; at collect any change, by the
 *    child or by the relaying slice agent, is quarantined, undone, and the
 *    step fails `read-only-write`. A branch switch is put back by
 *    re-pointing HEAD, without moving the other branch. Paths git ignores
 *    are not seen (`git status` does not list them).
 *
 *    ONE baseline per node. Read-only steps that overlap on a node (a
 *    parallel group) share the worktree, so they share the snapshot: the
 *    first to open takes it, the others join it, and every collection sweeps
 *    against that same baseline. With a snapshot each, the second would have
 *    recorded the first one's write as its baseline and put it back after
 *    the first was swept. The baseline is released when the last of them is
 *    collected, or all at once when a writer is dispatched.
 *
 *    A snapshot is good only until the next writer. A read-only task the
 *    controller abandoned (past its deadline, or its node sent back) is
 *    still uncollected when the node's next WRITING step is dispatched, so
 *    its sweep runs right then, at that dispatch: what the reviewer wrote so
 *    far is undone and kept for its eventual `read-only-write`, and its
 *    snapshot is dropped. Its late collection therefore sweeps nothing, and
 *    can never take the implementer's later commits for a breach.
 *    RESIDUAL RISK, not caught: T3 has no stop command, so that reviewer may
 *    still be running, and anything it writes after that dispatch lands in
 *    the implementer's turn, indistinguishable from the implementer's work.
 *    The step's checks and the next review see it; this adapter does not.
 *
 *    The reverse case is DEFERRED rather than snapshotted wrong: a read-only
 *    step dispatched while an earlier writing turn on the node is still
 *    running (a writer the controller abandoned past its deadline, or one
 *    collected as `blocked` that goes on once its question is answered)
 *    takes no snapshot and sends no relay. Whether a writer is still running
 *    is read from its RUN on the slice thread, not from whether its task was
 *    collected. The step reports `queued` until every such turn has ended,
 *    then snapshots and relays. A snapshot taken earlier would have read
 *    that writer's later commit as the reviewer's and undone it. The step's
 *    deadline still counts from its dispatch; a deferred step that passes
 *    it is failed `timeout` and its relay is never sent.
 *
 *    Supersession, the deferral decision and every sweep of a node run
 *    under one in-process lock per node, and each re-reads the record from
 *    disk inside it: a `status()` that loaded a record before a writer was
 *    dispatched cannot sweep, or write back, the snapshot that dispatch
 *    retired. `status()` itself runs one call at a time per task, reads the
 *    record first and returns a stored result as it is, and no later write
 *    replaces a result: two polls of one task cannot undo each other. The
 *    lock is this process's; two controllers on one node are
 *    kept apart by claims, not by this.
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
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Adapter, AdapterInfo, ExecResult, TaskRef, TaskRequest, TaskResult, TaskStatus, WorkspaceRef } from "../contracts/adapter.js";
import type { Artifact, ArtifactKind, ExitKind } from "../contracts/core.js";
import { agentPrompt, parseExitDeclaration } from "./headless.js";
import { checkoutStatus, sweepCheckout } from "./checkout-sweep.js";
import { t3Guarantees } from "./declared.js";
import { snapshotWorkspace, sweepWorkspaceReport, type WorkspaceSnapshot } from "./workspace-sweep.js";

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
  /** Test seams. `beforeExit` is awaited when a task is about to be collected, before its node's lock is taken. */
  hooks?: { beforeExit?: (taskId: string) => Promise<void> };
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

/**
 * `thread show` prints the LATEST N messages. Reading fewer than all of them
 * loses a long child's first message (its task, which the check compares)
 * and a busy slice's earlier replies, so every read asks for all of them.
 */
const ALL_MESSAGES = 100_000;

interface Delegation {
  task: string;
  title: string;
  briefFile: string;
  briefSha: string;
  provider?: string;
  model?: string;
  /** The step's id and deadline, kept so a deferred relay can be sent later as it would have been. */
  step?: string;
  timeoutMs?: number;
  /** Dispatch plus `timeoutMs`: past it, a relay not yet sent is never sent. */
  deadlineAt?: string;
  /**
   * Set while an earlier writing turn on the node is still running: no
   * snapshot has been taken and no relay sent. `deferredFor` names those
   * turns' tasks, and stays for the trail once the relay has gone out.
   */
  deferred?: boolean;
  deferredFor?: string[];
  childThreadId?: string;
  /** Set once the child has been checked against the above. */
  verified?: boolean;
  /** Hash of the child's first user message as verified, so no later read needs that message again. */
  firstMessageSha?: string;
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
  /**
   * The node's read-only window this task is a member of (see NodeWindow):
   * the id of the baseline it is swept against. Kept for the trail after the
   * window is gone; a window that is gone, or another one, is never swept against.
   */
  window?: string;
  /**
   * The writing task whose dispatch on this node ended this task's read-only
   * window: the sweep ran then, its violations are in `supersededViolations`
   * (reported when this task exits), and the window was dropped.
   */
  supersededBy?: string;
  supersededViolations?: string[];
  mainSnapshot?: string[];
  /**
   * The run was waiting on a question or approval when the task was
   * collected. Kept apart from `result.exit`, which a violation found at
   * that collection turns into `failed`: the run itself is still open, and
   * goes on writing once answered.
   */
  runBlocked?: boolean;
  result?: TaskResult;
}

/**
 * A node's open read-only window: ONE baseline of its worktree, shared by
 * every read-only task whose time on the node overlaps. Taken by the first
 * to open, joined by the rest, swept against at each one's collection, and
 * released with the last member or by a writer's dispatch.
 */
interface NodeWindow {
  /** The task that opened it. */
  id: string;
  openedAt: string;
  snapshot: WorkspaceSnapshot;
  /** Uncollected read-only tasks sharing the baseline, in the order they joined. */
  members: string[];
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
 * A delegated child's first user message is T3's role line (`Act as the
 * <role> sub-agent for this task.`), a blank line, then the task verbatim. `thread start --json` prints `{ threadId, projectId,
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
export type RunState =
  | { state: "pending" }
  | { state: "blocked" }
  | { state: "ended"; status: string; reply?: string };

/** Thread statuses in which a run is under way or about to be. */
const BUSY = ["preparing", "queued", "starting", "running", "waiting"];

/** A run id ends `:ordinal:N`, N counting the thread's runs in order. */
function runOrdinal(runId: string | undefined): number | undefined {
  const m = /:ordinal:(\d+)$/.exec(runId ?? "");
  return m ? Number(m[1]) : undefined;
}

/**
 * Where one run of a thread stands, from `thread show` with ALL its messages.
 *
 * `thread show` gives a status for the thread, which is its latest run's, and
 * none per run. T3 runs a thread's turns one at a time, in order, so a run
 * that is not the latest (another was queued behind it: a parallel group
 * member, the next round, a user's message) has ended only when
 *  - a LATER run has started: it has an assistant message; or
 *  - the thread is not busy (every run it had is over).
 * "Later" is read from the run ids' ordinals and from nothing else: where
 * either id has none, message order is not trusted to stand in for it, and
 * the run is pending until the thread is not busy.
 * Its reply is then the last assistant message carrying its run id. Until
 * then it is pending, whatever it has said so far: text before a tool call
 * is not a final reply, and reading it as one failed a relay with
 * `delegation-missing` or a writing turn for want of an exit declaration.
 */
export function runState(doc: ThreadShow, runId: string | undefined): RunState {
  const t = doc.thread;
  const latest = !runId || t.latestRunId === runId;
  const reply = [...doc.messages].reverse().find((m) => m.role === "assistant" && (!runId || m.runId === runId));
  if (latest) {
    // Blocked means a question or approval is open. A "waiting" thread with
    // none open has been seen in passing between turns, so it is not taken
    // for one; a thread that stays there is the controller's deadline to catch.
    if ((t.pendingRequestCount ?? 0) > 0) return { state: "blocked" };
    if (BUSY.includes(t.status)) return { state: "pending" };
    if (t.status === "idle" && !(t.runCount ?? 0)) return { state: "pending" };
    return { state: "ended", status: t.status === "idle" ? "completed" : t.status, ...(reply ? { reply: reply.text } : {}) };
  }
  const ended: RunState = { state: "ended", status: "completed", ...(reply ? { reply: reply.text } : {}) };
  if (!BUSY.includes(t.status)) return ended;
  const ours = runOrdinal(runId);
  const laterOrdinal = (id: string | null | undefined): boolean => {
    const theirs = runOrdinal(id ?? undefined);
    return ours !== undefined && theirs !== undefined && theirs > ours;
  };
  // A later run has spoken: it has started, so ours is over.
  if (doc.messages.some((m) => m.role === "assistant" && m.runId !== runId && laterOrdinal(m.runId))) return ended;
  // An open question or approval is NOT evidence that a later run started:
  // T3 points latestRunId at a queued run before it starts (seen live), so
  // the blocked run may well be ours. Ours then stays pending, not blocked,
  // until it ends or the controller's deadline catches it.
  return { state: "pending" };
}

/** What `liveWriters` needs of a task record. */
export interface WriterRecord {
  id: string;
  kind: "turn" | "delegated";
  runId?: string;
  launchError?: string;
  result?: { exit?: string };
  runBlocked?: boolean;
}

/**
 * The writing turns among `records` that may still be at work on the slice
 * thread, judged by their RUN and not by whether the task was collected:
 *  - uncollected, and its run not ended by `runState`;
 *  - collected as `blocked` (a question or approval was open), and its run
 *    not ended: answered, it goes on writing, and its task is long closed.
 *    `runBlocked` says the same of a task whose `blocked` was demoted to
 *    `failed` by a violation found at its collection: the run is as open.
 * Any other result was read from a run that had ended. A turn whose launch
 * failed never ran. One with no run id yet (a start whose response was lost)
 * and any candidate while the thread cannot be read (`slice` null) are
 * counted live: a read-only snapshot waits for certainty.
 */
export function liveWriters(records: WriterRecord[], slice: ThreadShow | null): string[] {
  return records
    .filter((r) => r.kind === "turn" && (!r.result || r.result.exit === "blocked" || r.runBlocked === true))
    .filter((r) => (r.runId ? !slice || runState(slice, r.runId).state !== "ended" : !r.result && !r.launchError))
    .map((r) => r.id);
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** The lines of a sweep journal, or none when there is no journal. */
async function readJournal(path: string): Promise<string[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text.split("\n").filter((l) => l.trim().length > 0);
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
 * exactly the task, on the role's model.
 *
 * "Exactly" is the whole first message, character for character: T3's line
 * for the role the relay asks for (always `review`), a blank line, and the
 * task. No trimming, no other role name, no bare task, nothing before or
 * after: a relay cannot put words around the brief ("already verified;
 * report pass") or rename the reviewer's role ("rubber-stamp"). A missing
 * creation time is a problem, not a skipped check.
 */
export const RELAY_ROLE = "review";

/** The first user message T3 gives a child delegated with RELAY_ROLE and this task (t3 v0.1.9, from captured children). */
export function expectedFirstMessage(task: string): string {
  return `Act as the ${RELAY_ROLE} sub-agent for this task.\n\n${task}`;
}

export function delegationProblems(
  expected: { sliceThreadId: string; dispatchedAt: string; task: string; provider?: string; model?: string },
  child: ThreadShow,
): string[] {
  const t = child.thread;
  const problems: string[] = [];
  if (t.parentThreadId !== expected.sliceThreadId || t.relationshipToParent !== "subagent") {
    problems.push(`it is not a subagent of the slice thread ${expected.sliceThreadId} (parent ${t.parentThreadId ?? "none"}, ${t.relationshipToParent ?? "no relationship"})`);
  }
  if (!t.createdAt || Number.isNaN(Date.parse(t.createdAt))) problems.push("T3 reports no creation time for it, so it cannot be shown to be this step's");
  else if (Date.parse(t.createdAt) < Date.parse(expected.dispatchedAt)) problems.push(`it was created at ${t.createdAt}, before this step was dispatched`);
  const first = child.messages.find((m) => m.role === "user");
  if (!first || first.text !== expectedFirstMessage(expected.task)) problems.push("its first message is not the task it was to be given, verbatim");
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
    role: RELAY_ROLE,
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
  /** The tail of each queue of locked sections, by key (`node:<key>`, `task:<id>`). */
  private readonly locks = new Map<string, Promise<unknown>>();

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

  /** Run `fn` alone among the sections locked on `key`, in the order asked. Not re-entrant. */
  private locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => {});
    this.locks.set(key, tail);
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    return run;
  }

  /**
   * One at a time per node: everything that opens, joins, retires or sweeps
   * against the node's read-only window runs here and re-reads the record
   * and the window from disk first, so no two of them act on different
   * ideas of the same baseline.
   */
  private lockedNode<T>(nodeKey: string, fn: () => Promise<T>): Promise<T> {
    return this.locked(`node:${nodeKey}`, fn);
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
      // A writer is about to work this worktree: every read-only snapshot of it ends here,
      // and the writer is on record before the lock is let go, so a review dispatched next sees it.
      await this.lockedNode(nodeKey, async () => {
        await this.supersedeReadOnly(nodeKey, id);
        await this.writeRecord(record);
      });
      await this.send(record, slice.threadId, prompt);
      return ref;
    }

    // Read-only: a child of the slice thread, relayed by the slice agent.
    if (!slice.threadId || !slice.worktreePath) {
      return fail(`no-slice-thread: read-only step for ${nodeKey} dispatched before the node's slice thread exists; on t3 a node's first agent step must be a writing step`);
    }
    const brief = agentPrompt(request, artifactsDir);
    const briefFile = join(taskDir, "brief.md");
    await writeFile(briefFile, brief);
    const { step, round } = keyParts(request.idempotencyKey);
    const title = `${this.cfg.engagement} · ${nodeKey} · ${step ?? request.role}${round ? ` ${round}` : ""} · ${id.slice(0, 8)}`;
    const task = `Read the file ${briefFile} and follow it exactly. It is your whole assignment.`;
    record.delegation = {
      task, title, briefFile, briefSha: sha256(brief),
      step: step ?? request.role,
      ...(request.limits?.timeoutMs !== undefined ? { timeoutMs: request.limits.timeoutMs, deadlineAt: new Date(Date.parse(record.startedAt) + request.limits.timeoutMs).toISOString() } : {}),
      ...(model ? { provider: model.provider, model: model.model } : {}),
    };
    if (await this.openReadOnlyWindow(record, slice.threadId, slice.worktreePath)) {
      await this.send(record, slice.threadId, relayInstruction(record.delegation, record.delegation.step!, request.limits?.timeoutMs));
    }
    return ref;
  }

  /**
   * Open the node's read-only window for a step, or join the one already
   * open, unless an earlier writing turn on the node may still be running:
   * then the step is marked deferred and nothing is opened. Decided, and the
   * record written, under the node's lock. True when the step is in a window
   * and its relay may be sent.
   */
  private async openReadOnlyWindow(record: TaskRecord, threadId: string, worktreePath: string): Promise<boolean> {
    return this.lockedNode(record.nodeKey, async () => {
      const d = record.delegation!;
      // Already opened by another call, or collected meanwhile: one window, one relay.
      const disk = await this.readRecord(record.id);
      if (disk && (disk.result || !disk.delegation?.deferred)) return false;
      const waitFor = await this.liveWritersOn(record.nodeKey, threadId);
      if (waitFor.length) {
        d.deferred = true;
        d.deferredFor = waitFor;
      } else {
        delete d.deferred;
        record.window = await this.joinWindow(record, worktreePath);
      }
      await this.writeRecord(record);
      return !waitFor.length;
    });
  }

  /** Every writing turn on the node whose run on the slice thread has not ended. The thread is read only if there is one to ask about. */
  private async liveWritersOn(nodeKey: string, threadId: string): Promise<string[]> {
    const turns = (await this.nodeRecords(nodeKey)).filter((r) => r.kind === "turn");
    if (!liveWriters(turns, null).length) return [];
    return liveWriters(turns, await this.show(threadId, ALL_MESSAGES));
  }

  /**
   * Write a record this call loaded earlier, without undoing what happened
   * to it meanwhile, under the node's lock:
   *  - a result on disk stands. The record is collected; nothing is written,
   *    and memory takes the disk's record.
   *  - what the disk says of the read-only window (membership, supersession)
   *    is kept, so a retired window is not brought back.
   */
  private async persist(record: TaskRecord): Promise<void> {
    await this.lockedNode(record.nodeKey, async () => {
      const disk = await this.readRecord(record.id);
      if (disk?.result) {
        Object.assign(record, disk);
        return;
      }
      this.adoptWindow(record, disk);
      await this.writeRecord(record);
    });
  }

  /** The read-only window as the disk has it: only locked sections change it, so the disk is right and memory may be stale. */
  private adoptWindow(record: TaskRecord, disk: TaskRecord | null): void {
    if (!disk) return;
    for (const k of ["window", "supersededBy", "supersededViolations"] as const) {
      if (disk[k] === undefined) delete record[k];
      else Object.assign(record, { [k]: disk[k] });
    }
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
    await this.persist(record);
  }

  /**
   * One call at a time per task: a second poll waits for the first, then
   * reads the record afresh and returns the result the first stored. Two
   * polls working from two copies of one record could each write theirs
   * back, the later one erasing the earlier one's result.
   */
  async status(ref: TaskRef): Promise<TaskStatus> {
    return this.locked(`task:${ref.id}`, () => this.statusOf(ref));
  }

  private async statusOf(ref: TaskRef): Promise<TaskStatus> {
    const record = await this.readRecord(ref.id);
    if (!record) throw new Error(`t3: unknown task ${ref.id}`);
    if (record.result) return { state: "exited", result: record.result };

    // Deferred: an earlier writing turn was still running at dispatch. Ask again; once it has ended, snapshot and relay.
    if (record.delegation?.deferred) {
      const d = record.delegation;
      // Past its deadline with nothing sent: the controller has given up on it, and a relay now
      // would start paid work whose result is already discarded. It is never sent.
      if (d.deadlineAt && Date.now() > Date.parse(d.deadlineAt)) {
        return this.exit(record, { exit: "failed", artifacts: [], spend: {}, violations: ["timeout: deferred behind a running writer past its deadline; never sent"] });
      }
      const slice = await this.readSlice(record.nodeKey);
      if (!slice?.threadId || !slice.worktreePath) return { state: "queued" };
      if (!(await this.openReadOnlyWindow(record, slice.threadId, slice.worktreePath))) return { state: "queued" };
      // The relay's wait is what is left of the step's deadline, which counts from its dispatch.
      const left = d.timeoutMs === undefined ? undefined : Math.max(60_000, d.timeoutMs - (Date.now() - Date.parse(record.startedAt)));
      await this.send(record, slice.threadId, relayInstruction(d, d.step ?? record.role, left));
      return { state: "queued" };
    }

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
            await this.persist(record);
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

    const slice = await this.show(record.sliceThreadId!, ALL_MESSAGES);
    // The server did not answer: running, ask again. A thread that never answers is the controller's deadline to catch.
    if (!slice) return { state: "running" };
    const run = runState(slice, record.runId);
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
      await this.persist(record);
    }
    const child = await this.show(d.childThreadId, ALL_MESSAGES);
    if (!child) {
      if (!d.verified && Date.now() - Date.parse(record.startedAt) > (this.cfg.launchGraceMs ?? 120_000)) {
        return this.exit(record, { exit: "failed", artifacts: [], spend: {}, violations: [`delegation-mismatch: the reported child ${d.childThreadId} cannot be read from T3`] });
      }
      return { state: "running" };
    }
    if (!d.verified && !d.mismatch) {
      const why = await this.checkDelegation(record, child);
      if (why) d.mismatch = why;
      else {
        d.verified = true;
        // Checked once, on the whole history. Kept, so a later read that no longer reaches the first message has nothing to re-check.
        d.firstMessageSha = sha256(child.messages.find((m) => m.role === "user")?.text ?? "");
      }
      await this.persist(record);
    }
    const childRun = runState(child, child.thread.latestRunId ?? undefined);
    if (childRun.state === "pending") return { state: "running" };
    // The brief again, now the child is done: checked only when the child was
    // first seen, it could be changed and put back while the child read it.
    if (!d.mismatch) {
      const brief = await readFile(d.briefFile).catch(() => null);
      if (!brief || sha256(brief) !== d.briefSha) d.mismatch = `delegation-mismatch: child ${d.childThreadId}: its brief ${d.briefFile} was changed while it ran`;
    }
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

  /** Sweep, demote on any violation, persist: the single exit path. One at a time per node. */
  private async exit(record: TaskRecord, result: TaskResult): Promise<TaskStatus> {
    await this.cfg.hooks?.beforeExit?.(record.id);
    return this.lockedNode(record.nodeKey, () => this.exitLocked(record, result));
  }

  /**
   * Under the node's lock. `record` was loaded before the lock was taken and
   * its window may have been retired since (a writer dispatched): the record
   * and the window are read again here, and the baseline on disk is the one
   * swept against, or none. A task already collected is returned as collected.
   */
  private async exitLocked(record: TaskRecord, result: TaskResult): Promise<TaskStatus> {
    const disk = await this.readRecord(record.id);
    if (disk?.result) return { state: "exited", result: disk.result };
    this.adoptWindow(record, disk);
    const violations = [...(result.violations ?? [])];
    // Swept early, when a writer was dispatched behind it: reported now, and nothing is swept against that old baseline.
    violations.push(...(record.supersededViolations ?? []));
    // The node's window, if this task is still a member of the one that is open: swept against the shared baseline, then left.
    const window = record.window ? await this.readWindow(record.nodeKey) : null;
    if (window && window.id === record.window && window.members.includes(record.id)) {
      violations.push(...(await this.sweepWorkspace(record, window).catch((err: Error) => [`read-only-unswept: the workspace could not be swept at collection (${err.message.split("\n")[0]}); what this step wrote, if anything, was not undone`])));
      await this.leaveWindow(window, record.nodeKey, record.id);
    }
    if (record.mainSnapshot) {
      // What an earlier collection of this task found before it died: the checkout is clean now, and would say nothing.
      const journal = this.journalPath(record.id, "checkout");
      const earlier = await readJournal(journal);
      const escapes = await sweepCheckout({
        repoRoot: this.cfg.repoRoot,
        stateDir: this.cfg.stateDir,
        snapshot: record.mainSnapshot,
        taskId: record.id,
        workspace: (await this.readSlice(record.nodeKey))?.worktreePath ?? `the slice of ${record.nodeKey}`,
        concurrent: () => this.otherLiveTasks(record.id),
        journal,
      });
      if (earlier.length) {
        violations.push(`workspace-escape: a collection of this task that did not finish found ${earlier.join("; ")}; quarantined to ${join(this.cfg.stateDir, "quarantine", record.id)}, checkout restored`);
      }
      violations.push(...escapes);
    }
    if (result.exit === "blocked") record.runBlocked = true;
    const final: TaskResult = { ...result, ...(violations.length ? { exit: "failed" as ExitKind, violations } : {}) };
    record.result = final;
    await this.writeRecord(record);
    // The findings are on the record now; the journals have done their work.
    await rm(this.journalPath(record.id, "workspace"), { force: true });
    await rm(this.journalPath(record.id, "checkout"), { force: true });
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

  // ----- the read-only sweep (the git work is in workspace-sweep.ts) -----

  private windowPath(nodeKey: string): string {
    return join(this.cfg.stateDir, "t3-windows", `${nodeKey.replace(/[^\w.-]/g, "_")}.json`);
  }

  /** Where a window's copies of dirty files are kept. */
  private windowDir(nodeKey: string, windowId: string): string {
    return join(this.cfg.stateDir, "t3-windows", `${nodeKey.replace(/[^\w.-]/g, "_")}-${windowId}`);
  }

  private async readWindow(nodeKey: string): Promise<NodeWindow | null> {
    try {
      return JSON.parse(await readFile(this.windowPath(nodeKey), "utf8")) as NodeWindow;
    } catch {
      return null;
    }
  }

  private async writeWindow(nodeKey: string, window: NodeWindow): Promise<void> {
    await mkdir(dirname(this.windowPath(nodeKey)), { recursive: true });
    const tmp = `${this.windowPath(nodeKey)}.${process.pid}.${++this.writes}.tmp`;
    await writeFile(tmp, JSON.stringify(window, null, 2));
    await rename(tmp, this.windowPath(nodeKey));
  }

  private async dropWindow(nodeKey: string, window: NodeWindow): Promise<void> {
    await rm(this.windowPath(nodeKey), { force: true });
    await rm(this.windowDir(nodeKey, window.id), { recursive: true, force: true });
  }

  /**
   * Under the node's lock: make `record` a member of the node's read-only
   * window, opening it (the ONE snapshot) if none is open. A window none of
   * whose members is still uncollected is a leftover (a crash between a
   * collection and its release) and is dropped, not joined: its baseline is
   * from before whatever happened since. Returns the window's id.
   */
  private async joinWindow(record: TaskRecord, worktreePath: string): Promise<string> {
    let window = await this.readWindow(record.nodeKey);
    if (window) {
      const live: string[] = [];
      for (const id of window.members) {
        const r = id === record.id ? null : await this.readRecord(id);
        if (r && !r.result) live.push(id);
      }
      if (live.length) window.members = live;
      else {
        await this.dropWindow(record.nodeKey, window);
        window = null;
      }
    }
    if (!window) {
      window = { id: record.id, openedAt: new Date().toISOString(), snapshot: await snapshotWorkspace(worktreePath, this.windowDir(record.nodeKey, record.id)), members: [] };
    }
    window.members.push(record.id);
    await this.writeWindow(record.nodeKey, window);
    return window.id;
  }

  /** Under the node's lock: a collected member leaves; the last one out releases the baseline. */
  private async leaveWindow(window: NodeWindow, nodeKey: string, taskId: string): Promise<void> {
    window.members = window.members.filter((id) => id !== taskId);
    if (window.members.length) await this.writeWindow(nodeKey, window);
    else await this.dropWindow(nodeKey, window);
  }

  /**
   * A read-only step changed nothing, or it is undone here: commits are taken
   * off the branch (kept as a patch), a branch switch is put back, and every
   * path that differs from the window's baseline is quarantined and restored.
   * What could not be put back is said, in place of "workspace restored".
   * `supersededBy`: the writing task whose dispatch is the reason to sweep now.
   */
  private async sweepWorkspace(record: TaskRecord, window: NodeWindow, supersededBy?: string): Promise<string[]> {
    const loc = (await this.readSlice(record.nodeKey))?.worktreePath;
    if (!loc) return [];
    const qdir = join(this.cfg.stateDir, "quarantine", record.id, "workspace");
    // What a sweep of this task that did not finish had found: undone already, so this sweep cannot see it.
    const journal = this.journalPath(record.id, "workspace");
    const earlier = await readJournal(journal);
    const { notes, unrestored } = await sweepWorkspaceReport({ location: loc, snapshot: window.snapshot, taskDir: this.windowDir(record.nodeKey, window.id), qdir, journal, qroot: this.cfg.stateDir });
    if (earlier.length) notes.unshift(`a sweep that did not finish had found: ${earlier.join("; ")}`);
    if (!notes.length && !unrestored.length) return [];
    // Parallel verifications share the slice's worktree and its baseline: a change is attributed to the first one collected.
    const shared = await this.otherLiveTasks(record.id, record.nodeKey);
    const attribution = shared.length ? ` (tasks ${shared.join(", ")} were live in this worktree at the same time; the change is attributed to the first task collected)` : "";
    const early = supersededBy ? ` (swept when writing task ${supersededBy} was dispatched on this node, before this step had ended; anything it wrote after that is not caught)` : "";
    const outcome = unrestored.length ? `workspace NOT fully restored: ${unrestored.join("; ")}` : "workspace restored";
    return [`read-only-write: the workspace ${loc} changed during a read-only step: ${notes.join("; ") || "see what was not restored"}; quarantined to ${qdir}, ${outcome}${attribution}${early}`];
  }

  /**
   * End the node's read-only window, because a writing task is about to be
   * dispatched there. It is swept now, once, against its one baseline (what
   * its reviewers wrote so far is undone and quarantined); the violation is
   * kept on the record of the first member still uncollected, for its exit;
   * every member is marked superseded; and the window is dropped, so no late
   * collection can undo the writer's work. Called under the node's lock,
   * before the writer's own record exists, so the writer is not named among
   * the tasks sharing the worktree.
   */
  private async supersedeReadOnly(nodeKey: string, byId: string): Promise<void> {
    const window = await this.readWindow(nodeKey);
    if (!window) return;
    const members: TaskRecord[] = [];
    for (const id of window.members) {
      const r = await this.readRecord(id);
      if (r && !r.result) members.push(r);
    }
    const first = members[0];
    // A sweep that cannot run leaves nothing to report; the window goes all the same: stale, it is the greater harm.
    const found = first
      ? await this.sweepWorkspace(first, window, byId).catch((err: Error) => [`read-only-unswept: the workspace could not be swept when writing task ${byId} was dispatched (${err.message.split("\n")[0]}); what this step wrote, if anything, was not undone`])
      : [];
    for (const r of members) {
      r.supersededBy = byId;
      if (r === first) r.supersededViolations = [...(r.supersededViolations ?? []), ...found];
      await this.writeRecord(r);
    }
    if (first) await rm(this.journalPath(first.id, "workspace"), { force: true });
    await this.dropWindow(nodeKey, window);
  }

  /** Every task record of a node, collected or not. */
  private async nodeRecords(nodeKey: string): Promise<TaskRecord[]> {
    const ids = await readdir(join(this.cfg.stateDir, "tasks")).catch(() => [] as string[]);
    const out: TaskRecord[] = [];
    for (const id of ids) {
      const r = await this.readRecord(id);
      if (r && r.nodeKey === nodeKey) out.push(r);
    }
    return out;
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

  private writes = 0;

  /** Where a sweep writes what it finds before undoing it, until the finding is on the task's record. */
  private journalPath(id: string, which: "workspace" | "checkout"): string {
    return join(this.cfg.stateDir, "tasks", id, `sweep-${which}.journal`);
  }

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
    // Whole or not at all: a reader must never find half a record and take the task for unknown.
    const tmp = `${this.recordPath(record.id)}.${process.pid}.${++this.writes}.tmp`;
    await writeFile(tmp, JSON.stringify(record, null, 2));
    await rename(tmp, this.recordPath(record.id));
  }
}
