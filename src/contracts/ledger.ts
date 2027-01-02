/**
 * Ledger + gate contracts — percheron's durable runtime state (G3/G4).
 *
 * Authority split (resolves the two-ledger risk from spec-format):
 *  - BUSINESS states live with the provider (for em: the engagement file,
 *    written only via Provider.onTransition).
 *  - PIPELINE state lives here: which step, which round, which task, spend.
 *  - The EVENT LOG is append-only; a fresh controller resumes from
 *    (provider graph + pipeline states + events) alone — files, no memory.
 */

import type { Artifact, BudgetSpend, ExitKind, GuardExceeded, SchemaRef, SpecDoc } from "./core.js";
import type { TaskRef } from "./adapter.js";
import type { DecisionRecord, InputManifest, Precedent, Ruling, SourcePin } from "./decision.js";
import type { Ref } from "./core.js";
import type { FindingRecord } from "./finding.js";

/** Why the controller stopped waiting on a task it could not stop. */
export type AbandonReason = "timeout" | "not-cancellable";

export interface NodePipelineState {
  nodeKey: string;
  /** Current step id in the pipeline template, or null before first dispatch. */
  stepId: string | null;
  /** Loop-backs taken this generation, all edges (monotonic: part of every idempotency key). */
  round: number;
  /** Loop-backs per edge (`"validate->implement": 2`) — what guards.maxRounds bounds. */
  rounds?: Record<string, number>;
  /**
   * Per loop-back edge, a hash of the workspace as it stood when the edge was
   * last taken (the commit, and anything not yet committed). The same hash on
   * the next pass means nothing changed in between: what guards.noProgress acts on.
   */
  loopbacks?: Record<string, string>;
  /**
   * Per loop-back edge out of a check, the failure the work was last sent back
   * with (a hash of it, timings taken out) and the commit the workspace was on.
   * The same failure on the next pass, after a change that touched nothing the
   * failure names, is also no progress.
   */
  failures?: Record<string, { signature: string; commit: string }>;
  /**
   * Reopen generation: incremented each time a human reopens the node after
   * an escalation. Rounds restart per generation, and the generation is part
   * of every idempotency key so a reopened round 0 is a NEW dispatch, not the
   * finished task handed back by an idempotent adapter. Absent = 0.
   */
  generation?: number;
  /** Total transitions consumed (bounded by guards.maxHops). */
  hops: number;
  /** Hops spent in earlier reopen generations (hops restart per generation; see Controller.reopen). */
  lifetimeHops?: number;
  activeTask?: TaskRef;
  /** Parallel-group tasks, keyed by member step id (reviewer ‖ critic). */
  /** `feedback` is what a member that failed hands the next step (its findings, a named violation): kept here because members exit on different ticks. */
  groupTasks?: Record<string, { ref: TaskRef; exit?: string; feedback?: string }>;
  /**
   * Deadlines the CONTROLLER keeps, by task id: set at dispatch when the
   * task has a wall-clock limit and its adapter cannot stop a task at one
   * (`guarantees.deadline` below "harness"). Past it, a task still running
   * is routed `failed` with a `timeout` violation.
   */
  taskDeadlines?: Record<string, { at: string; ms: number }>;
  /**
   * Tasks the controller gave up on that may still be running: past a
   * deadline it keeps itself, or sent back when the adapter cannot cancel.
   * Each is polled until it exits; its result is recorded (`abandoned-exited`)
   * and never routed. One the adapter can no longer report on (unknown task,
   * or a status that has failed on every poll for a day) is dropped and recorded the same way,
   * with an `abandoned-lost` violation.
   */
  abandoned?: Array<{
    ref: TaskRef;
    stepId: string;
    reason: AbandonReason;
    since: string;
    /** When `status()` began failing on every poll; cleared by one that answers. The give-up limit counts from here. */
    failingSince?: string;
  }>;
  spend: BudgetSpend;
  /**
   * Put back at a step by `percheron retry` and not yet let through: it takes
   * a place under `scheduling.maxConcurrent` like any node that starts, and
   * waits its turn when the places are taken.
   */
  waiting?: boolean;
  /** Set when parked at a human gate (G3) — cleared only by observed fact. */
  /**
   * `doneSeen` is how many nodes of the engagement were done when the gate last
   * asked whether the base had moved (a gate with `whenBaseMoves`): it asks
   * once on parking, then once each time another node finishes.
   */
  parked?: { gateStepId: string; since: string; doneSeen?: number };
  /**
   * The base was brought into a parked node's branch, and its checks are being
   * run again: the check steps still to run, and the gate the node returns to
   * when the last one passes. A check that fails takes its own `on.failed`.
   */
  recheck?: { steps: string[]; gate: string };
  /** External refs harvested from steps (pr URL, branch) — fed to provider transitions. */
  refs: Record<string, string>;
  /** Terminal outcome; absent while the node is live. */
  terminal?: "done" | "escalated";
  /** The step the node stood at when it escalated: where `percheron retry` puts it back. */
  escalatedAt?: string;
}

/**
 * The typed verdict a judge step records: one line per rubric criterion, a
 * score in [0, 1] and the evidence the score rests on. Parsed from the
 * judge task's `verdict` artifact; unparseable means no verdict, never a
 * route.
 */
export interface JudgeVerdict {
  rubric: string;
  criteria: Array<{ id: string; score: number; evidence?: string; note?: string }>;
  summary?: string;
}

export type LedgerEvent =
  /**
   * `inputs` is what the task was given beyond the provider's context: the
   * decisions in force, by id and version. The controller builds it, never the
   * agent, so "which work consumed this decision" is an observed fact.
   */
  | {
      kind: "dispatched"; nodeKey: string; stepId: string; task: TaskRef; inputs?: InputManifest;
      /**
       * What was dispatched, said on the event so a reader need not work it
       * out from the node's state: the run (kind `run`, the id decisions cite
       * in `madeBy.run`), who it ran as, and where in the node's life it fell.
       */
      run?: Ref; role?: string; model?: string; round?: number; generation?: number; readOnly?: boolean;
      /**
       * Where the case for this dispatch was filed (what the agent was
       * given, and where the workspace stood), and the hash of that file, so
       * a case that was changed afterwards is seen to have been.
       */
      case?: { ref: string; sha256: string };
    }
  | {
      kind: "exited"; nodeKey: string; stepId: string; exit: ExitKind; artifacts: Artifact[];
      /**
       * Which dispatch this ends, and what it cost and left behind. `exit` is
       * the controller's verdict; `reported` is what the adapter said, when
       * the controller demoted it (a missing artifact, a violation).
       */
      task?: TaskRef; run?: Ref; spend?: BudgetSpend; summary?: string; commit?: Ref; reported?: ExitKind; violations?: string[];
    }
  /**
   * `ms` is how long the step's commands ran, re-runs included. Absent on a ledger written before it was recorded.
   * `measures` is what the commands reported about the work in `MEASURE <name> <number>` lines: numbers kept
   * beside the verdict, which is still the exit code alone.
   */
  | { kind: "check"; nodeKey: string; stepId: string; pass: boolean; detail: string; ms?: number; measures?: Record<string, number> }
  /**
   * A check command failed on tests outside the node's diff, was run again
   * with nothing changed, and passed: those tests failed for no reason in the
   * work. `evidence` is where the failed attempt's output was filed.
   */
  | { kind: "flaked"; nodeKey: string; stepId: string; command: string; tests: string[]; evidence?: string }
  | { kind: "judged"; nodeKey: string; stepId: string; rubrics: string[]; verdict: JudgeVerdict | null; detail: string }
  | { kind: "gate-parked"; nodeKey: string; stepId: string }
  | { kind: "gate-cleared"; nodeKey: string; stepId: string; evidence: Artifact[] }
  /**
   * The work was refused at a gate and the gate's `failed` route taken. `by`
   * says who refused: a person (`percheron reject`), or the controller, on a
   * fact the gate's `failedOn` names, and then `evidence` is the deliveries
   * that said so. A ledger written before `by` existed names nobody, and
   * only a person could refuse then.
   */
  | { kind: "gate-rejected"; nodeKey: string; stepId: string; summary: string; by?: Ref; evidence?: Artifact[] }
  | { kind: "guard-exceeded"; nodeKey: string; exceeded: GuardExceeded }
  | { kind: "escalated"; nodeKey: string; summary: string }
  /**
   * The controller stopped waiting on a task it could not stop (the adapter
   * declares `cancel: false`, or a cancel failed). The task may still be
   * running; whatever it produces is collected and ignored.
   */
  | { kind: "abandoned"; nodeKey: string; stepId: string; task: TaskRef; reason: AbandonReason; detail: string }
  /**
   * An abandoned task finished, or was given up on because the adapter can
   * no longer report on it (exit `failed`, an `abandoned-lost` violation).
   * Recorded for the trail; never routed.
   */
  | { kind: "abandoned-exited"; nodeKey: string; stepId: string; task: TaskRef; exit: ExitKind; artifacts: Artifact[]; violations?: string[] }
  /** A human reopened an escalated node with a recorded reason (operator action). */
  /** `stepId` is set by `percheron retry`: the node went back to that step, not to the entry. */
  /** `by` is who did it: `human/<name>` for an operator, `controller/<id>` when the controller sent the node back itself. */
  | { kind: "reopened"; nodeKey: string; summary: string; stepId?: string; by?: Ref }
  /**
   * The decisions one agent step recorded, as one batch. A later batch from
   * the same node and step adds to the earlier ones and may revise them by
   * key. A decision the step does not name again stays in force: a rerun that
   * only revises its work keeps its earlier choices without restating them,
   * and those choices still need a ruling. Only a decision the step names in
   * `withdrawn` is superseded, and never one a human has ruled on. `dropped`
   * names what was refused at the boundary and why (no basis, unknown class).
   * `unpinned` names citations of a file and line that were not there to pin:
   * the decision is kept, and what it says it stands on could not be found.
   */
  | { kind: "decided"; nodeKey: string; stepId: string; decisions: DecisionRecord[]; dropped?: string[]; withdrawn?: string[]; unpinned?: string[] }
  /**
   * What one reviewing step's findings file held, read by the controller when
   * the step exited. Each finding's structure is here and its sentence is not:
   * that stays in the file, and `line` says where. An empty `findings` is a
   * pass that found nothing. `dropped` names what was refused and why (no
   * citation, no class, a class the engagement does not declare). Recorded
   * for counting; nothing routes on it.
   */
  | { kind: "found"; nodeKey: string; stepId: string; findings: FindingRecord[]; resolved?: number; noteConflicts?: number; dropped?: string[]; source?: { ref: string; sha256?: string } }
  /** A human (or a ratified standing rule) confirmed or overruled a decision. */
  | { kind: "ruled"; ruling: Ruling }
  /** Repeated rulings generalised into a rule, awaiting a human. */
  | { kind: "rule-proposed"; rule: Precedent }
  | { kind: "rule-ratified"; rule: Ref; by: Ref }
  /** A rule that no longer holds. It stays on the record with the reason; it is no longer handed out. */
  | { kind: "rule-retired"; rule: Ref; by: Ref; reason: string }
  /** A scout pinned the context a later step will read. */
  | { kind: "brief-pinned"; nodeKey: string; stepId: string; sources: SourcePin[] }
  /** A translator saw something happen in an outside system. */
  /**
   * `attributes` are typed, bounded fields the translator copied out (a branch
   * name, a commit). Never free text from the outside system.
   */
  | { kind: "fact-observed"; subject: Ref; fact: string; source: SourcePin; attributes?: Record<string, string> }
  /**
   * Decisions this node was handed from an earlier engagement have since
   * changed there, and the node was sent back. `decisions` names each one at
   * the version now in force, so the same change is acted on once.
   */
  | { kind: "inputs-changed"; nodeKey: string; decisions: Ref[] }
  /**
   * A controller took the node for itself until `until`. Written with an
   * append condition, so of two controllers that reach for a node at once,
   * the store lets one through. Another controller leaves the node alone
   * while the claim is live; a claim that is not renewed lapses, which is how
   * a dead controller's work is picked up.
   */
  | { kind: "claimed"; nodeKey: string; by: string; until: string }
  /**
   * The work graph as the provider derived it. Written when a run starts and
   * the graph differs from the one last recorded, so the record holds each
   * shape the plan has had. `hash` is of the nodes as listed here.
   */
  | {
      kind: "graph-derived";
      derivedFrom: SchemaRef;
      hash: string;
      nodes: Array<{ key: string; dependsOn: string[]; title?: string; tracking?: string; orderingHint?: number; group?: string; specs?: SpecDoc[] }>;
    }
  /**
   * What the engagement was run with: the pipeline's steps and each role's
   * adapter and model, the guards and the budgets. Written when a run starts
   * and any of it differs from what was last recorded.
   */
  | {
      kind: "configured";
      hash: string;
      mode?: string;
      roles: Array<{ role: string; adapter: string; model?: string }>;
      steps: Array<{ id: string; kind: string; role?: string }>;
      guards?: Record<string, number | string>;
      budgets?: Record<string, unknown>;
      maxConcurrent?: number;
    }
  /**
   * At a reopen, the adapter brought the node's branch up to date with its
   * base: `from` and `to` are the branch's commit before and after. When the
   * merge conflicted it was undone (`merged: false`, `to` equals `from`) and
   * the files are named, for the agent to do by hand.
   */
  | { kind: "base-updated"; nodeKey: string; base: string; from: string; to: string; merged: boolean; conflicts?: string[] }
  /** The adapter opened the pull request a gate waits on. */
  | { kind: "pr-opened"; nodeKey: string; stepId: string; url: string; pullRequest?: Ref }
  /**
   * The code a finished node's change touched, by name: the declarations whose
   * own lines differ between the node's branch and where it left its base.
   * Read from syntax (see `src/symbols.ts`), so it is `observed`, and it says
   * what was changed, not who uses it. `partial` names files the parser could
   * not fully read; `omitted` counts symbols left out over the spec's limit.
   */
  | {
      kind: "symbols-touched";
      nodeKey: string;
      language: string;
      base: string;
      commit?: Ref;
      repo?: Ref;
      files: number;
      symbols: Array<{ ref: Ref; name: string; kind: string; path: string; lines: [number, number]; within?: Ref }>;
      partial?: string[];
      omitted?: number;
    };

export interface LedgerEventRecord {
  at: string; // ISO timestamp
  event: LedgerEvent;
}

/**
 * "Write this only if nobody else has written about this node since I looked."
 * `after` is the opaque position `load` or an earlier write returned. This is
 * what lets more than one writer share a ledger: a second controller, or an
 * operator ruling while the controller runs, loses the race cleanly instead
 * of overwriting. A writer that passes no condition asserts it is alone.
 */
export interface AppendCondition {
  nodeKey: string;
  after: string;
}

/** A refused write is a result, not an exception: re-load, re-decide, try again. */
export type WriteResult =
  | { ok: true; position: string }
  | { ok: false; conflict: true; position: string };

export interface Ledger {
  load(): Promise<{
    nodes: NodePipelineState[];
    events: LedgerEventRecord[];
    /** Where the log stood when this was read; pass it back as `AppendCondition.after`. */
    position: string;
  }>;
  /** Single write path (em's `engagement set` discipline, kept). */
  setNodeState(state: NodePipelineState, condition?: AppendCondition): Promise<WriteResult>;
  append(event: LedgerEvent, condition?: AppendCondition): Promise<WriteResult>;
}

/**
 * An earlier engagement this one builds on, read and never written. Its ledger
 * is the source: the decisions made there, the rulings on them and the
 * precedent they left reach this engagement's agents without anyone copying
 * them across, and a change there sends the work that rested on it back here.
 */
export interface UpstreamSource {
  /** The earlier engagement's name: the first segment of its decision ids. */
  engagement: string;
  /**
   * Which of its decisions a node here is handed. `same-node`: those made by
   * the node with the same key, and any made engagement-wide. `all`: every one.
   */
  decisions: "all" | "same-node";
  /**
   * What a node here waits for before it starts. `settled`: the earlier work
   * it rests on is finished (done, or parked at a human gate). `ruled`: that,
   * and every decision it would be handed has a ruling.
   */
  wait: "settled" | "ruled";
  load(): Promise<UpstreamSnapshot>;
}

export interface UpstreamSnapshot {
  events: LedgerEventRecord[];
  nodes: NodePipelineState[];
  /** The node keys in the earlier engagement's plan now. A decision from any other node is orphaned and not handed on. */
  liveNodes: string[];
}

/**
 * Standing rules a person ratified in other engagements, as the graph the
 * ledger service keeps knows them. This is advice from a projection: it may
 * be behind the ledgers it was built from, and a source that cannot answer
 * gives nothing. A run never waits on it and never fails for it.
 */
export interface PrecedentSource {
  standing(): Promise<Precedent[]>;
}

/**
 * Human gates are durable interrupts (G3): the node parks at zero cost, and
 * the wake signal is an OBSERVED EXTERNAL FACT — the PR is merged, the doc is
 * ratified — never a chat reply. Observers are code registered by name (the
 * em/git/gh observer checks `merged` via the forge API).
 */
export interface AcceptanceSpec {
  candidate: string; // e.g. the PR URL
  verdicts: string[]; // e.g. ["merged"]
  evidenceRef: string;
  /**
   * When the node began the work this gate accepts. An observer that finds its
   * candidate by a reusable name (a branch) ignores anything seen before this,
   * so an old merge of a branch with the same name does not clear a new gate.
   */
  notBefore?: string;
  /** The branch the node's work is merged into, when the node names one. An observer that looks for a merge looks there. */
  base?: string;
  /** What the gate's spec says refuses the work. Absent: nothing the observer sees does, and only a person can. */
  failedOn?: GateFailedOn;
  /** The commit the node's branch is on, when the controller knows it. Checks of any other commit say nothing about the work as it stands. */
  head?: string;
  /** The facts this node has already been sent back on, by the id of each one's source. None of them refuses it again. */
  actedOn?: string[];
  /**
   * How many more facts the caller can remember in `actedOn`. An observer acts on no more new facts than
   * this, so that none it acts on is forgotten and acted on again. Absent: as many as there are.
   */
  room?: number;
}

/**
 * What an outside system can say that refuses the work at a gate, as the
 * spec's `acceptance.failedOn` gives it. See the spec reference.
 */
export interface GateFailedOn {
  /** Check runs only. The names of those that count, or `all`: any check run of the head commit. */
  checks?: string[] | "all";
  /** Commit statuses only. The contexts of those that count, or `all`: any status of the head commit. */
  statuses?: string[] | "all";
  reviews?: "changes-requested";
}

/**
 * An observer's finding that the work was refused. Every word of `summary`
 * and `feedback` is the observer's own or the spec's: nothing an outside
 * system's users wrote is in them, because `feedback` is handed to an agent.
 */
export interface GateRefusal {
  /** One line for the ledger and the log. */
  summary: string;
  /** What the agent sent back is told: what refused it, and where to read the rest for itself. */
  feedback: string;
  evidence: Artifact[];
  /** The source id of each fact acted on, to be given back as `actedOn`. */
  facts: string[];
}

export interface AcceptanceObserver {
  id: string;
  check(acceptance: AcceptanceSpec): Promise<{
    satisfied: boolean;
    evidence: Artifact[];
    /** Set only when `acceptance.failedOn` is, and never with `satisfied`: the gate takes its `failed` route. */
    refused?: GateRefusal;
  }>;
}

/**
 * Where translated facts from outside systems are read from. Facts belong to
 * no engagement: a pull request is merged whether or not anything waits on it.
 * `subject` is a `Ref.id` such as `github/<owner>/<repo>/pull/<n>`.
 */
export interface FactSource {
  /** Every fact recorded about the subject, oldest first. Only `fact-observed` events. */
  facts(subject: string): Promise<LedgerEventRecord[]>;
}
