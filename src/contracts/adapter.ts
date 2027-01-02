/**
 * Adapter contract — the executor behind a role binding (G5).
 *
 * An adapter is the thin layer that makes percheron portable: the same
 * pipeline dispatches to a local Claude Code subagent, a Claude cloud session,
 * a GitHub Actions run, or an OpenRig seat, through this one surface. Every
 * 2026 cloud product exposes the createTask/observe shape (landscape finding);
 * the adapter normalizes it.
 *
 * Two findings from writing this contract (fed back into spec-format):
 *
 *  1. `exec` lives HERE, not in the controller. Guarantee-class `check` steps
 *     (L2 tier 1) must run where the workspace is — a cloud node's tests run
 *     in the cloud workspace, not on the controller's machine. The controller
 *     still owns pass/fail judgment; the adapter only provides located,
 *     deterministic execution.
 *
 *  2. `idempotencyKey` is mandatory on createTask. A crashed controller must
 *     be able to re-issue the same dispatch and get the SAME task, not a
 *     duplicate (the OpenRig `workflow operation <key>` lost-response lesson).
 */

import type {
  Artifact,
  ArtifactKind,
  BudgetSpend,
  ExitKind,
} from "./core.js";
import type { InputManifest } from "./decision.js";
import type { Ref } from "./core.js";
import type { NodeContext } from "./provider.js";

/**
 * How an adapter keeps one guarantee:
 *  - "harness": the executor PREVENTS the breach (a denied tool, a budget
 *    flag the agent process stops at, a kill at the deadline);
 *  - "sweep":   the breach is DETECTED after the fact, undone where it can be,
 *    and reported as a named violation, so the task exits `failed`;
 *  - "none":    nothing enforces it.
 */
export type Enforcement = "harness" | "sweep" | "none";

/** Strongest first: a declared level satisfies any level at or after it. */
export const ENFORCEMENT_ORDER: readonly Enforcement[] = ["harness", "sweep", "none"];

/**
 * What an adapter actually guarantees, declared once and checked before
 * anything is dispatched. A spec that depends on a guarantee the adapter
 * keeps only by sweep must accept that explicitly; one it does not keep at
 * all is refused. An adapter declares what it DOES, never what it would like
 * to: a declaration stronger than the implementation is a lie the controller
 * cannot catch.
 */
export interface AdapterGuarantees {
  /** `TaskRequest.readOnly`: the task cannot change its workspace. */
  readOnly: Enforcement;
  /** `limits.usd`. "sweep" means spend is REPORTED and checked at collect. */
  budgetUsd: Enforcement;
  /** `limits.maxTurns`. */
  maxTurns: Enforcement;
  /**
   * `limits.timeoutMs`. "harness" means the adapter stops the task at the
   * deadline. Below that the controller supplies the sweep itself: an
   * overdue task is routed `failed` with a `timeout` violation and whatever
   * it produces later is ignored. So the effective level is never "none".
   */
  deadline: Enforcement;
  /** `cancel()` really stops the task. False: the controller abandons it instead and says so. */
  cancel: boolean;
  /** Writes outside the task's workspace (the main checkout) are prevented or swept. */
  workspaceConfinement: Enforcement;
}

/** The guarantees a spec can depend on, and so can accept at a weaker level. */
export const ACCEPTABLE_GUARANTEES = ["readOnly", "budgetUsd", "maxTurns", "deadline"] as const;
export type AcceptableGuarantee = (typeof ACCEPTABLE_GUARANTEES)[number];

export interface AdapterInfo {
  id: string; // "local-subagent" | "claude-cloud" | ...
  version: string;
  /** Declared enforcement of every guarantee the contract names. Required: silence is not a declaration. */
  guarantees: AdapterGuarantees;
  /** How completion is learned. Controllers prefer "events", fall back to "poll". */
  observation: Array<"events" | "poll">;
  workspaceKinds: Array<"worktree" | "branch" | "vm" | "container">;
  /** Honest ceilings (sessions, fires/hr). Undeclared = controller assumes 1. */
  maxConcurrentTasks?: number;
  /**
   * A workspace costs something while it exists (a hosted sandbox, a VM): the
   * controller releases it when its node is done. The node's work is already
   * on its branch and its evidence in the archive. A node that escalated
   * keeps its workspace, for whoever looks into it.
   */
  releaseWhenDone?: boolean;
  /**
   * A workspace need not be a node's own. True when all of this holds, which
   * is what `percheron replay` stands on (docs/extending.md, "An adapter a
   * replay can run on"):
   *  - `provisionWorkspace(key, { branch, base })` takes a key that is no node
   *    of the engagement and a commit SHA as `base`, and gives a new workspace
   *    on a new branch at exactly that commit, one per key;
   *  - `exec` runs in that workspace before any task has, and a file the
   *    controller wrote (an absolute path on its machine) can be read there;
   *  - `createTask` runs the agent in `request.workspace`, never in a
   *    workspace looked up from `request.context.key`;
   *  - `request.model` is honoured per task;
   *  - `releaseWorkspace` removes that workspace and leaves its branch.
   * Undeclared: replay refuses the adapter.
   */
  detachedWorkspaces?: boolean;
}

/**
 * One repository inside a workspace. A node that spans repositories has one
 * member per repository; at most one should be writable under any single task
 * credential.
 */
export interface WorkspaceMember {
  /** `<host>/<owner>/<name>`, the same id a `Ref` of kind `repo` carries. */
  repo: string;
  /** Working branch the node's changes land on. */
  branch?: string;
  /** Base pinned to a commit when the workspace was provisioned. */
  baseRevision?: string;
  /** Where it is mounted inside the workspace. */
  path?: string;
  writable?: boolean;
}

export interface WorkspaceRef {
  id: string;
  kind: "worktree" | "branch" | "vm" | "container";
  /** Path, branch name, or environment id — adapter-interpreted. */
  location: string;
  /**
   * The commit the workspace held when last handed over. Two adapters do not
   * share a filesystem: when a node's steps run on different adapters, the
   * pushed branch at this revision is how the second one reaches the first
   * one's work. Absent on a single-adapter engagement.
   */
  revision?: string;
  /** Present when the node spans more than one repository. */
  members?: WorkspaceMember[];
}

export interface TaskRequest {
  /**
   * Stable across controller crashes: hash of (engagement, nodeKey, stepId,
   * round). Adapters MUST return the existing task for a repeated key.
   */
  idempotencyKey: string;
  role: string;
  /** Model the role binding resolved to. The CONTROLLER has already enforced
   * independence constraints (critic model ≠ implementer model) before this
   * call; adapters just honor the value. */
  model?: string;
  /** Path to the role's node contract file (L1) — inputs/outputs/forbidden. */
  contractRef: string;
  context: NodeContext;
  /**
   * The decisions in force for this task, by id and version. The readable
   * form travels in `context` (a file in `briefRefs`); this is the record of
   * exactly what was handed over, for adapters that keep their own trace.
   */
  inputs?: InputManifest;
  workspace: WorkspaceRef;
  /** Reviewer/critic run read-only; adapters must enforce it (a guarantee,
   * not a request — the harness denies writes, the prompt doesn't ask), at
   * the level `AdapterInfo.guarantees.readOnly` declares. A "sweep" adapter
   * restores the workspace and reports `read-only-write`. */
  readOnly?: boolean;
  /**
   * Blindness (L4) is enforced by WITHHOLDING: the controller simply never
   * puts sibling outputs in `context`. This field exists so adapters with
   * shared surfaces (a common workspace, a queue) also suppress those
   * channels; it is defense in depth, not the primary mechanism.
   */
  blindTo?: string[];
  /** Declared artifacts (L5). The adapter collects them; the controller
   * refuses the exit if any declared artifact is missing. */
  produces: ArtifactKind[];
  /**
   * Per-task ceilings, computed by the controller AT DISPATCH (remaining
   * node budget, spec per-task caps) and enforced by the adapter as
   * guarantees (headless `--max-budget-usd`, `--max-turns`, a kill at the
   * deadline). A task that hits one exits `failed` with the limit named in
   * `TaskResult.violations`. Each limit is enforced at the level the
   * adapter's `guarantees` declare; the controller refuses a spec whose
   * limits an adapter cannot keep unless the role accepts it explicitly.
   */
  limits?: BudgetSpend & { timeoutMs?: number; maxTurns?: number };
}

export interface TaskRef {
  adapterId: string;
  id: string;
}

export interface TaskResult {
  /** Mapped by the adapter onto the closed enum — never free text. */
  exit: ExitKind;
  artifacts: Artifact[];
  spend: BudgetSpend;
  /**
   * How many turns the run took, where the harness reports it. Absent means
   * not reported, never zero. Nothing routes on it; a replay prints it.
   */
  turns?: number;
  /** Pointer to the raw transcript/log for the evidence archive, if any. */
  transcriptRef?: string;
  /**
   * The one sentence the agent closed with, where the harness reports one.
   * Bounded by the adapter. It is the agent's own account, recorded as such:
   * the ledger keeps it for a person or a query to read, and nothing routes on it.
   */
  summary?: string;
  /**
   * The commit the task left on the node's branch, when the adapter knows it
   * (kind `commit`). The id is the one a forge translator would give the same
   * commit, `github/<owner>/<repo>/commit/<sha>`, so the two meet.
   */
  commit?: Ref;
  /**
   * Guarantee violations the ADAPTER detected and enforced, named for the
   * ledger and for loop feedback: a workspace escape (stray writes outside
   * the task's workspace, quarantined), a limit hit (`max-turns`,
   * `max-budget-usd`, `timeout`). Non-empty ⇒ `exit` is `failed`; the
   * controller never routes a violating task as done.
   */
  violations?: string[];
}

export type TaskStatus =
  | { state: "queued" | "running" }
  | { state: "exited"; result: TaskResult };

export interface TaskEvent {
  at: string; // ISO timestamp
  taskId: string;
  kind: "started" | "progress" | "exited";
  detail?: string;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface Adapter {
  info(): AdapterInfo;

  /**
   * Worktree locally; branch/VM/container in the cloud. Idempotent per node.
   * branch/base come from the provider's node data (em: `impl/<key>` on
   * `main`, never stacked) — the adapter must not invent its own convention.
   */
  provisionWorkspace(
    nodeKey: string,
    opts?: { branch?: string; base?: string },
  ): Promise<WorkspaceRef>;
  releaseWorkspace(ws: WorkspaceRef): Promise<void>;

  /** Dispatch one agent step. MUST be idempotent on request.idempotencyKey. */
  createTask(request: TaskRequest): Promise<TaskRef>;

  status(ref: TaskRef): Promise<TaskStatus>;

  /** Push observation, where the harness supports it (webhooks, hooks). */
  events?(ref: TaskRef): AsyncIterable<TaskEvent>;

  /**
   * Stop a task. An adapter whose `guarantees.cancel` is false may make this
   * a no-op; the controller never calls it expecting an effect then, and
   * marks the task abandoned instead.
   */
  cancel(ref: TaskRef): Promise<void>;

  /**
   * Located deterministic execution for `check` steps: run a command IN the
   * node's workspace, return the raw result. No judgment here — the
   * controller compares against the check's expected schema/exit code.
   */
  exec(
    ws: WorkspaceRef,
    command: string[],
    opts?: { timeoutMs?: number },
  ): Promise<ExecResult>;

  /**
   * Optional: file a controller-produced artefact (a failing check's full
   * output) with the node's evidence and return a ref the ledger can carry.
   * An adapter without durable storage omits it; the controller then keeps
   * only the excerpt (scale benchmark finding 11).
   */
  recordEvidence?(nodeKey: string, name: string, content: string): Promise<string>;

  /**
   * Optional: open the pull request a `pr-merged` gate waits on, for a branch
   * this adapter has pushed, and return its URL. Called by the controller when
   * a node reaches such a gate with no pull request yet, so the pull request
   * appearing is the signal that the work is ready for a person. Idempotent:
   * an open pull request for the branch is returned, not duplicated. An
   * adapter that leaves delivery to people omits it.
   */
  openPullRequest?(nodeKey: string, request: { branch: string; base: string; title: string; body: string }): Promise<string>;

  /**
   * Optional: bring the node's branch up to date with its base, with the
   * adapter's own credential (the agent has none): fetch the base and merge
   * it into the branch. A merge that conflicts is undone and the files named,
   * with the fetched base left in place so the agent can merge it by hand.
   * It is how a change made on the base after a node began (a corrected
   * document, a ruling written down) reaches work already in progress.
   * `mergeRef` is the name an agent in the workspace gives `git merge` to
   * reach the same base (`origin/<base>` when absent).
   */
  updateBase?(nodeKey: string, request: { branch: string; base: string }): Promise<{ from: string; to: string; merged: boolean; conflicts?: string[]; mergeRef?: string }>;

  /**
   * The controller is about to exit on purpose (`percheron stop`, SIGTERM):
   * end what the controller's OWN process owns, which is running `exec`
   * commands (a check's gradle client, say), and nothing else. Agent tasks
   * are detached by design and must survive; they are collected on resume.
   * A check that was running is simply re-run on resume.
   */
  shutdown?(): Promise<void>;
}
