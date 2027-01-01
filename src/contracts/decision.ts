/**
 * Decision contracts — the decide, record, rule, rerun loop.
 *
 * An agent that meets a choice the spec does not settle makes it, and leaves
 * a record instead of stopping to ask. A human rules on the record later:
 * confirm, overrule, or confirm with an exception. An overrule reruns the work
 * that consumed the decision and nothing else. Rulings accumulate as
 * precedent.
 *
 * Three rules hold the loop together:
 *  - A decision with no basis is dropped at the boundary, the way an uncited
 *    finding is. "I chose X" without "because of this line" is not a record.
 *  - Nothing is edited and nothing is deleted. An overrule is a new version;
 *    a stale precedent is invalidated with a date and a reason.
 *  - A human ruling wins. An agent that re-decides a ruled question on a rerun
 *    is ignored.
 */

import type { Ref } from "./core.js";

/** How expensive it is to be wrong. This, not the agent's mood, decides proceed versus wait. */
export const REVERSIBILITY = ["cheap", "costly", "irreversible"] as const;
export type Reversibility = (typeof REVERSIBILITY)[number];

/** Categorical on purpose: a number here would be read as a probability, and it is not one. */
export const CONFIDENCE = ["low", "medium", "high"] as const;
export type Confidence = (typeof CONFIDENCE)[number];

export type DecisionStatus =
  /** Made by an agent, no human has ruled. */
  | "in-force"
  | "confirmed"
  /** A human replaced the choice; the record now carries the human's choice. */
  | "overruled"
  /** The step that made it ran again and no longer makes it. */
  | "superseded";

/** Where a decision applies. Wider scopes are visible to more nodes. */
export const SCOPE_LEVELS = ["node", "engagement", "repo", "org"] as const;
export type ScopeLevel = (typeof SCOPE_LEVELS)[number];

/** What a decision stands on: a doc line, a rule id, a URL, an earlier ruling. */
export interface Citation {
  /** `path:line`, a URL, a rule id. Required, as on a `Finding`. */
  cite: string;
  ref?: Ref;
  note?: string;
  /**
   * For a `path:line` citation: the line, and a hash of what it read when the
   * decision was recorded. Written by the controller, never by the agent. It
   * is how a basis that has since changed is seen (`src/controller/basis.ts`).
   * The line's text is not kept.
   */
  pin?: { line: number; sha256: string };
}

export interface DecisionOption {
  id: string;
  text: string;
  pro?: string;
  con?: string;
}

export interface DecisionRecord {
  /** kind `decision`; `version` starts at "1" and rises when the choice changes. */
  ref: Ref;
  /**
   * The kind of question. A closed set declared by the engagement spec: the
   * unit for the overrule rate, the autonomy table and precedent lookup.
   */
  class: string;
  scope: { level: ScopeLevel; ref: Ref };
  /** One sentence. */
  question: string;
  /** Every option the agent weighed, so a human can pick another without redoing the analysis. */
  options: DecisionOption[];
  /** An option id. */
  choice: string;
  basis: Citation[];
  confidence: Confidence;
  reversibility: Reversibility;
  /**
   * What would show the choice to be wrong, in one sentence: the decision as
   * a claim that can fail, not a settled fact. Shown to the person who rules
   * and handed to later work with the decision, so whoever meets the
   * condition can say so.
   */
  wrongIf?: string;
  /** What the agent believes rests on this. Always a claim; the observed set comes from dispatch manifests. */
  claimedDependents: Ref[];
  madeBy: { role: string; model?: string; run: Ref };
  decidedAt: string;
  supersedes?: Ref;
  /**
   * The standing rule this decision only applies. The agent claims it; the
   * controller keeps the claim only when that rule is in force for the same
   * class, and then files the decision as confirmed by the rule, out of the
   * review queue. A person can still open it and overrule it.
   */
  applies?: Ref;
}

export const RULING_OUTCOMES = ["confirm", "overrule", "confirm-with-exception"] as const;
/**
 * `confirm-with-exception` is for the human who agrees with the decision in
 * general and wants it narrowed here. Without it the only way to say so is to
 * overrule, which discards a sound decision and inflates the overrule rate.
 */
export type RulingOutcome = (typeof RULING_OUTCOMES)[number];

export interface Ruling {
  /** kind `ruling`. */
  ref: Ref;
  /** The decision and the exact version the human saw. */
  decision: Ref;
  outcome: RulingOutcome;
  /** An option id. Required for `overrule`. */
  replacementChoice?: string;
  /**
   * Present when none of the agent's options was right and the human wrote
   * their own: the option is added to the record and `replacementChoice`
   * names it. In the first replay this was nearly half of all overrules.
   */
  replacementOption?: DecisionOption;
  /** Required unless the outcome is `confirm`. It becomes the rerun's feedback and the precedent's text. */
  reason?: string;
  /** Whether this settles one decision or speaks to its whole class in scope. */
  effect: "this-decision" | "class-in-scope";
  ruledBy: Ref;
  /** When the human first opened the record, for time to review. */
  firstOpenedAt?: string;
  ruledAt: string;
  via: "cli" | "pull-request" | "chat" | "standing-rule";
}

/** Derived from rulings. Never hand-written, never deleted. */
export interface Precedent {
  /** kind `rule`. */
  ref: Ref;
  class: string;
  /**
   * The rule holds whatever class a decision is recorded under, not only its
   * own: for a mechanism that turns up under several classes (one field, named
   * in a naming decision here and a field-shape decision there). Only a person
   * writing a standing rule can say so.
   */
  everyClass?: boolean;
  scope: DecisionRecord["scope"];
  /** The rule as an agent should read it: one or two sentences, in the human's words where there are any. */
  statement: string;
  /** The facts the supporting rulings turned on, so a later case can be told apart. */
  turnedOn: string[];
  support: { rulings: Ref[]; confirm: number; overrule: number; exception: number };
  /** A case ruling is evidence. A standing rule has been ratified by a human and is looked up first. */
  authority: "case" | "standing";
  validFrom: string;
  validTo?: string;
  invalidatedBy?: Ref;
  /** Staleness control: look at this again by then. */
  reviewBy?: string;
}

/**
 * One row of the autonomy table: what may happen to a decision of this class
 * before a human has ruled. Data, read by the controller; not a prompt.
 */
export interface AutonomyRule {
  class: string;
  scopeLevel?: ScopeLevel;
  /** `proceed`: record only. `queue`: proceed and list for review. `wait`: park until ruled. */
  mode: "proceed" | "queue" | "wait";
  /** A decision less reversible than this waits, whatever the mode says. */
  maxReversibility: Reversibility;
}

/**
 * One entry of a pinned brief: a pointer to something that lives elsewhere,
 * the hash of what was read, and the small part the agent actually saw. The
 * source may be edited or deleted later; the hash shows that it changed and
 * the excerpt keeps what the work was based on. Shape borrowed from the
 * in-toto resource descriptor.
 */
export interface SourcePin {
  /** kind `source`. */
  ref: Ref;
  /** "repo" | "github" | "gitlab" | "slack" | "jira" | "linear" | a telemetry backend. */
  system: string;
  /** Permalink, or a path at a commit. */
  uri: string;
  /** Hash of the canonical bytes retrieved. */
  sha256: string;
  /** The source's own version where it has one: a commit SHA, an issue's updated-at, a message timestamp. */
  versionMarker?: string;
  retrievedAt: string;
  /** The filter or query that selected it. */
  query?: string;
  /** Bounded and scrubbed. Never a full transcript or raw log lines. */
  excerpt?: string;
}

/** What a task was given. Built by the controller at dispatch. */
export interface InputManifest {
  /** Decisions in force for the task, each with the version handed over. */
  decisions: Ref[];
  precedents?: Ref[];
  sources?: Array<Pick<SourcePin, "ref" | "sha256">>;
}
