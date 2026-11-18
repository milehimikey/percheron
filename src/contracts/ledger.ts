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

import type { Artifact, BudgetSpend, ExitKind, GuardExceeded } from "./core.js";
import type { TaskRef } from "./adapter.js";
import type { DecisionRecord, InputManifest, Precedent, Ruling, SourcePin } from "./decision.js";
import type { Ref } from "./core.js";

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
  groupTasks?: Record<string, { ref: TaskRef; exit?: string }>;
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
  /** Set when parked at a human gate (G3) — cleared only by observed fact. */
  parked?: { gateStepId: string; since: string };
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
  | { kind: "dispatched"; nodeKey: string; stepId: string; task: TaskRef; inputs?: InputManifest }
  | { kind: "exited"; nodeKey: string; stepId: string; exit: ExitKind; artifacts: Artifact[] }
  | { kind: "check"; nodeKey: string; stepId: string; pass: boolean; detail: string }
  | { kind: "judged"; nodeKey: string; stepId: string; rubrics: string[]; verdict: JudgeVerdict | null; detail: string }
  | { kind: "gate-parked"; nodeKey: string; stepId: string }
  | { kind: "gate-cleared"; nodeKey: string; stepId: string; evidence: Artifact[] }
  | { kind: "gate-rejected"; nodeKey: string; stepId: string; summary: string }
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
  | { kind: "reopened"; nodeKey: string; summary: string; stepId?: string }
  /**
   * The decisions one agent step recorded, as one batch. A later batch from
   * the same node and step adds to the earlier ones and may revise them by
   * key. A decision the step does not name again stays in force: a rerun that
   * only revises its work keeps its earlier choices without restating them,
   * and those choices still need a ruling. Only a decision the step names in
   * `withdrawn` is superseded, and never one a human has ruled on. `dropped`
   * names what was refused at the boundary and why (no basis, unknown class).
   */
  | { kind: "decided"; nodeKey: string; stepId: string; decisions: DecisionRecord[]; dropped?: string[]; withdrawn?: string[] }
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
  | { kind: "claimed"; nodeKey: string; by: string; until: string };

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
}

export interface AcceptanceObserver {
  id: string;
  check(acceptance: AcceptanceSpec): Promise<{
    satisfied: boolean;
    evidence: Artifact[];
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
