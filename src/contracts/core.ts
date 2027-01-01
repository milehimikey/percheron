/**
 * percheron contract surface v0.1 — shared types.
 *
 * Design source: harness-design-2026-10/spec-format.md (vault). Component ids
 * (S1–S5, L1–L5, G1–G5) reference design-base.md §2.
 *
 * Two closed enums anchor everything: exits and artifact kinds. Both grow only
 * by a schema-version bump, never by free text — a loop that can invent its own
 * exit names can talk itself past a gate.
 */

export const EXIT_KINDS = ["done", "handoff", "blocked", "failed"] as const;
export type ExitKind = (typeof EXIT_KINDS)[number];

/**
 * The three-artifact exit contract (L5), the two review products, the judge's
 * typed verdict, the decisions an agent made on the way (`decision`), and a
 * scout's pinned context (`brief`).
 */
export const ARTIFACT_KINDS = [
  "pr",
  "findings",
  "evidenceMap",
  "continuationNote",
  "report",
  "verdict",
  "decision",
  "brief",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface Artifact {
  kind: ArtifactKind;
  /** Path (relative to the evidence archive) or URL. */
  ref: string;
  /** Content hash where the artifact is a file — evidence is tamper-evident. */
  sha256?: string;
  summary?: string;
}

/**
 * What a `Ref` may name. Closed, like the exits: the identifier scheme is the
 * join between the work record, the design, the code and the running system,
 * and a join key that anyone may invent joins nothing.
 */
export const REF_KINDS = [
  "engagement",
  "node",
  "step",
  "run",
  "decision",
  "ruling",
  "rule",
  "spec",
  "source",
  "actor",
  "repo",
  "commit",
  "pullRequest",
  "symbol",
  "service",
  "deploy",
  "signal",
] as const;
export type RefKind = (typeof REF_KINDS)[number];

/**
 * A stable reference to one thing, inside or outside percheron. `id` is
 * deterministic (`<namespace>/<name>`, for example `toolshed/flag-neighbor`),
 * never a database-generated value, so the same thing gets the same id from
 * every translator and on every rebuild.
 */
export interface Ref {
  kind: RefKind;
  id: string;
  /** Version or content hash where the thing is versioned (a decision's version, a commit SHA). */
  version?: string;
}

/**
 * How a link between two things is known. `observed`: the controller or a
 * deterministic translator wrote it from a typed event. `inferred`: an actor
 * claimed it. An inferred link is never silently promoted; a ruling or a
 * check confirms it and the claim stays on the record.
 */
export type Basis = "observed" | "inferred";

/** A versioned schema the controller pins and CI-checks (S4). */
export interface SchemaRef {
  id: string; // e.g. "engagementPlan"
  version: string; // semver range the consumer requires, e.g. ">=1.4"
}

/**
 * One node of the derived work-graph (G1). Providers map their domain item
 * (an em slice, a ticket, a doc) onto this; the controller never sees the
 * domain, only this shape.
 */
export interface WorkNode {
  key: string;
  /** Keys of nodes whose completion this node's dispatch waits on (G2). */
  dependsOn: string[];
  /** Human-facing title; for em this is the resolved exact PR title. */
  title?: string;
  /** External tracking key (issue id etc.), opaque to the controller. */
  tracking?: string;
  /**
   * Ordering hint only (em: the level). Orders dispatch for readability;
   * gates nothing — dispatchability is dependsOn + readiness, never this.
   */
  orderingHint?: number;
  /**
   * The larger piece of work this node is part of, where the provider knows
   * one (em: the storyline the slice is declared in). What a person hands
   * over and assesses is usually this, not the node, so `percheron report`
   * adds its measures up by it. Gates nothing and orders nothing.
   */
  group?: string;
  /** Provider-specific facts, opaque to the controller, passed to context. */
  meta: Record<string, string>;
  /**
   * The design documents this node carries out, where the provider knows them
   * (for em: the slice's document). Recorded with the work graph, so the
   * record says which version of which document each piece of work was for.
   */
  specs?: SpecDoc[];
}

/** One design document, as it stood when the graph was derived. */
export interface SpecDoc {
  /** kind `spec`; id `<model>/<name>`, for example `toolshed/my-account`; `version` is the hash of its content. */
  ref: Ref;
  title?: string;
  /** Where it is, relative to the model's directory: what a citation `path:line` names. */
  path?: string;
  /** The document it belongs to (for em: the model), when there is one. */
  partOf?: Ref;
}

export interface WorkGraph {
  nodes: WorkNode[];
  /** The provider schema this graph was derived from, for the ledger record. */
  derivedFrom: SchemaRef;
}

/** Routing data for dispatch (G2). blockedBy carries codes, never prose. */
export interface Readiness {
  ready: boolean;
  blockedBy: string[];
}

export type Severity = "blocker" | "major" | "minor";

/** A review finding. An uncited finding is dropped at the boundary (L2). */
export interface Finding {
  severity: Severity;
  /** Doc line / rule id the finding stands on — required, not optional. */
  citation: string;
  text: string;
}

export interface Guards {
  /**
   * Retries permitted PER LOOP-BACK EDGE (a route to an earlier or the same
   * step) before the node escalates (L3). `validate->implement` and
   * `critique->implement` are separate budgets, so a lint slip cannot spend a
   * findings round (scale benchmark finding 6). `maxRounds: 3` means that edge
   * may be taken three times; the fourth escalates. maxHops still bounds the
   * traversal as a whole.
   */
  maxRounds: number;
  /** Total step transitions a node may execute (adopted from OpenRig). */
  maxHops: number;
  /**
   * What happens when work is sent back to a writing step along the same
   * loop-back edge twice and the workspace has not changed in between: the
   * agent was given a failure it did nothing about, so a third verdict on the
   * same work would only repeat. `escalate` (the default) stops there and
   * asks a person; `off` lets `maxRounds` run its course.
   */
  noProgress?: "escalate" | "off";
}

export interface BudgetSpend {
  usd?: number;
  tokens?: number;
  wallClockMs?: number;
}

/**
 * A guard failure names the guard (adopted verbatim from the OpenRig spike:
 * "fails the instance honestly with the guard named"). This is a result,
 * not an exception — guard exhaustion is an expected, routable outcome.
 */
export interface GuardExceeded {
  guard: "maxRounds" | "maxHops" | "budget" | "timeout" | "noProgress";
  limit: number;
  actual: number;
  nodeKey: string;
  /** What was counted — for maxRounds, the loop-back edge (`critique->implement`). */
  detail?: string;
}
