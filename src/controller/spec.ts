/**
 * EngagementSpec — the typed form of `engagement.yaml` (spec-format v0.1).
 *
 * v0.1 of the controller consumes the parsed object; file loading (YAML) is a
 * later, mechanical addition. The shape mirrors the vault's spec-format doc:
 * closed exit enum, step kinds encoding the evidence hierarchy, guards,
 * provider-owned business-state mapping as data.
 */

import type { AcceptableGuarantee } from "../contracts/adapter.js";
import type { ArtifactKind, ExitKind, Guards } from "../contracts/core.js";
import type { GateFailedOn } from "../contracts/ledger.js";

/** Routing target: another step, node completion, or human escalation. */
export type RouteTarget = string | "node-done" | "escalate";

export interface AgentStepSpec {
  id: string;
  kind: "agent";
  role: string;
  /** Role contract file (L1) — inputs/outputs/forbidden, read by the worker. */
  contractRef: string;
  produces: ArtifactKind[];
  readOnly?: boolean;
  /**
   * Sibling agent-step ids that run CONCURRENTLY with this one as a group
   * (reviewer ‖ critic). Every member must declare the same group (each
   * listing the others) and an identical `on` map; the group joins when all
   * members exit, and the aggregate exit is `failed` if any member failed,
   * `blocked` if any blocked, else `done`. Independence (L4) is withholding:
   * members get the same node context and never each other's output.
   */
  parallelWith?: string[];
  on: Partial<Record<ExitKind, RouteTarget>>;
}

export interface CheckStepSpec {
  id: string;
  kind: "check";
  /**
   * argv arrays, no shell. `{key}` substitutes the node key. All commands
   * exiting 0 = "done"; any non-zero = "failed". Run via the node adapter's
   * `exec` (adapter-located, controller-judged).
   */
  run: string[][];
  /**
   * Re-run a failing command up to this many times when every test it names
   * as failing lies outside the node's diff (another slice's test timing out
   * on a shared container, say). 0 or absent: every failure is the node's.
   * A re-run that fails again, or a failure that names no test, or one that
   * names a test the diff touches, is routed as `failed` at once.
   */
  retryUnrelated?: number;
  /**
   * The step changes something that cannot be taken back: it applies a plan,
   * runs a migration, publishes a release. The loader then requires that the
   * only way into it is a human gate that waits for an observed fact, that a
   * failure escalates, and that nothing is retried. The step's own commands
   * should act on an artifact made before that gate (a saved plan and its
   * hash), so what runs is what the person accepted.
   */
  irreversible?: boolean;
  /**
   * Exit codes by which a command says "this failure is not the work's to
   * fix": credentials ran out, a tool is missing on the machine, the pipeline
   * has no price for a resource. The node escalates at once with the command's
   * output, whatever `on.failed` says. No round is spent, nothing is re-run,
   * and the output is not kept as feedback for the agent. After the cause is
   * fixed, `percheron retry` runs the step again without a new agent task.
   */
  escalateOn?: number[];
  on: Partial<Record<"done" | "failed", RouteTarget>>;
}

export interface HumanStepSpec {
  id: string;
  kind: "human";
  gate: { summary: string; evidenceRef?: string };
  acceptance: {
    /**
     * Registered AcceptanceObserver id, or `sign-off`: the gate is cleared by
     * a named person with `percheron accept`, recorded on the ledger, and by
     * nothing else. For the acts only a person can perform and no outside
     * system records, such as ratifying a document. Or `decisions-ruled`:
     * the gate clears when every decision the node made has a ruling, read
     * from the ledger. Put it before a step that must not run on choices no
     * person has looked at.
     */
    observer: string;
    /** Which node ref is the candidate (e.g. "pr" or "branch"). */
    candidateRef: string;
    verdicts: string[];
    /**
     * What the forge can say that refuses the work, so that the gate takes
     * its `failed` route with nobody running `percheron reject`. With the
     * `pr-merged` observer only. Absent: the gate waits for its verdict or
     * for a person, as it always did.
     */
    failedOn?: GateFailedOn;
  };
  /**
   * What a node parked here does when its base has moved: the adapter merges
   * the base into the node's branch (once on parking, then each time another
   * node of the engagement finishes). A merge that brought something in sends
   * the node through `recheck`, check steps run in order with no agent task,
   * and back to this gate when they pass; one that fails takes its own
   * `on.failed`. A merge that conflicts sends the node to `conflicts` with the
   * conflicted files named (absent: it escalates). Without this key a parked
   * branch stays as it was cut, and two nodes that pass alone can conflict or
   * break each other at merge.
   */
  whenBaseMoves?: { recheck: string[]; conflicts?: RouteTarget };
  on: Partial<Record<"done" | "failed", RouteTarget>>;
}

/** v0.1: judge steps are pass-through placeholders (advisory by design). */
/**
 * The typed tier (L2, advisory): a rubric is scored criterion by criterion and
 * the verdict is recorded as evidence for the human at the gate. A judge never
 * routes: `on.done` is always taken, whatever the scores and whatever the
 * judge task did. Scored by a read-only agent task under `role` (default
 * `judge`), which must be bound under `roles`.
 */
export interface JudgeStepSpec {
  id: string;
  kind: "judge";
  role: string;
  /** Resolved path of the judge's node contract (default: the shipped roles/judge.md). */
  contractRef: string;
  /** Rubric ids as written in the spec. */
  rubrics: string[];
  /** Resolved rubric files, one per id: `<specDir>/rubrics/<id>.md`, else the shipped `rubrics/<id>.md`. */
  rubricRefs: string[];
  on: Partial<Record<"done", RouteTarget>>;
}

/** Acceptances the controller answers itself, with no registered observer and no candidate. */
export const BUILT_IN_GATES = ["sign-off", "decisions-ruled"] as const;
export const isBuiltInGate = (observer: string): boolean => (BUILT_IN_GATES as readonly string[]).includes(observer);

export type StepSpec =
  | AgentStepSpec
  | CheckStepSpec
  | HumanStepSpec
  | JudgeStepSpec;

/** Business-state names are the PROVIDER's vocabulary, declared as spec data. */
export interface BusinessTransitions {
  onDispatch?: string; // em: "building"
  onGateParked?: string; // em: "awaiting-merge"
  onGateCleared?: string; // em: "merged"
  onEscalate?: string; // em: "held"
  onReopen?: string; // em: "planned" — a human reopened an escalated node
}

export interface RoleBinding {
  adapter: string;
  model?: string;
  independence?: RoleIndependence;
  /**
   * Guarantees this role's adapter keeps below "harness" that the spec takes
   * on knowingly, each at the weakest level accepted. Without it a "sweep" is
   * a warning and a "none" an error (see controller/guarantees.ts). Read-only
   * accepts `sweep` at most.
   */
  accept?: Partial<Record<AcceptableGuarantee, "sweep" | "none">>;
}

export interface RoleIndependence {
  /** Separate process/session per task — true for every adapter so far. */
  freshContext?: boolean;
  /** Roles whose model this role must NOT share (checked statically at load). */
  modelNot?: string[];
  /** Step ids whose outputs are withheld — documentation of the default. */
  blindTo?: string[];
}

export interface EngagementSpec {
  /** Schema version of the spec file this object came from (loader-set). */
  specVersion?: string;
  name: string;
  /** S1/S2: signed-off goal and briefing, absolute paths, injected into every
   * agent step's `briefRefs` ahead of the provider's own. */
  engagement?: {
    mode?: "build" | "investigate";
    goalSpec?: string;
    briefing?: string;
  };
  /** S4 pins, carried for the host's CI check; the controller does not verify them. */
  tools?: Record<string, unknown>;
  /** Adapter configs by id — adapters are code; the host instantiates them from this. */
  adapters?: Record<string, unknown>;
  /** Observer configs by id, the same way. An observer with no entry runs on its defaults. */
  observers?: Record<string, unknown>;
  /** S3 authority knobs. Only the implemented values validate. */
  policy?: {
    ratifiers?: string[];
    mergeAuthority?: "human";
    exceptionRouting?: "human_only";
  };
  work: {
    provider: string;
    config: unknown;
    transitions?: BusinessTransitions;
  };
  roles: Record<string, RoleBinding>;
  pipeline: {
    entry: string;
    guards: Guards;
    steps: StepSpec[];
  };
  scheduling?: {
    maxConcurrent?: number;
    /**
     * Stop starting new nodes when several have stopped on what is likely one
     * question, so it is answered once and not once per node. Nodes under way
     * finish; a node a person sent back still starts. Absent: never held.
     */
    holdWhen?: {
      /** This many nodes stand escalated at the same step. */
      escalatedAtStep?: number;
      /** This many nodes have an unruled decision of the same class. */
      unruledInClass?: number;
    };
  };
  /**
   * The closed set of kinds a reviewing step may file a finding under. With
   * it, a finding with no class, or another class, is dropped at the boundary
   * and named in the ledger. Absent: a class is optional and any is kept.
   */
  findings?: { classes: string[] };
  /**
   * The decision loop. `classes` is the closed set of question kinds an agent
   * may record a decision under; a decision of any other class is dropped at
   * the boundary. Absent: any class is accepted.
   */
  decisions?: {
    classes?: string[];
    /**
     * Whose decisions a task is handed, besides its own node's and any made
     * engagement-wide. `direct` (default): the nodes it depends on. `upstream`:
     * everything it depends on, however far back. In the first replay
     * `upstream` handed one slice 51 decisions.
     */
    handover?: "direct" | "upstream";
    /**
     * Whether a task is also handed the standing rules people ratified in
     * other engagements, read from the graph the ledger service keeps.
     * `standing` (the default when the ledger is remote): those whose class is
     * one of this engagement's. `off`: only this engagement's own and its
     * declared upstreams'.
     */
    fromGraph?: "standing" | "off";
  };
  /**
   * Record the code each finished node touched, by name, for the languages
   * listed (`kotlin`). Off when absent. `max` bounds the symbols recorded for
   * one node (default 300); the rest are counted, not listed.
   */
  symbols?: { languages: string[]; max?: number };
  /**
   * Earlier engagements this one builds on, in the order given. `spec` is the
   * absolute path of the earlier engagement's spec file. See `UpstreamSource`
   * for `decisions` and `wait`.
   */
  upstream?: Array<{ spec: string; decisions: "all" | "same-node"; wait: "settled" | "ruled" }>;
  /**
   * Where pipeline state and the event log are kept. Absent: one JSON file in
   * the adapter's state directory, for one writer on one machine. `remote`:
   * the URL of a ledger service (see `server/`), for writers that share an
   * engagement; node claims are then switched on.
   */
  ledger?: { remote: string };
  /**
   * Tell a person when a node stops for them: one POST to a webhook when a
   * node escalates or parks at a gate. The URL is a secret and lives in the
   * environment variable `urlEnv` names. `format: slack` sends the body a
   * Slack incoming webhook takes. `on` narrows which stops are told. A
   * courtesy, not a guarantee: a failed notice is logged and not retried.
   */
  notify?: { webhook: { urlEnv: string; format?: "json" | "slack" }; on?: Array<"escalated" | "gate-parked"> };
  budgets?: {
    /**
     * Node-wide cap. Checked AT DISPATCH: a step is not dispatched when the
     * node's spend has reached the cap (guard `budget`, named), and every
     * dispatched task carries the remaining headroom as its own ceiling. A
     * task that exits `done` is never killed for budget after the fact — the
     * work exists; the next dispatch is where the guard bites (benchmark
     * finding: the post-exit guard killed a successful run).
     */
    perNodeUsd?: number;
    /**
     * Least headroom worth dispatching into (default 0). Below it the node is
     * treated as exhausted rather than sent a task that dies on its first
     * API call.
     */
    dispatchFloorUsd?: number;
    /** Per-task ceilings, enforced by the adapter (headless flags / kill). */
    perTask?: {
      usd?: number;
      maxTurns?: number;
      timeoutMs?: number;
    };
  };
}
