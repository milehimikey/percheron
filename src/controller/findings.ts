/**
 * Findings as data: what a reviewing step wrote in `findings.md`, read by the
 * controller into a record the ledger keeps, and what the engagement's
 * findings add up to.
 *
 * Why it exists: a finding used to be a line in a file. The ledger held the
 * file's path, so nothing could say which kind of finding keeps coming back,
 * and the rule "an uncited finding is dropped" was a sentence in a contract.
 * A kind of finding that recurs across nodes is a check or a contract line
 * nobody has written yet; counting them is how that is seen.
 *
 * What the ledger gets is the structure of each finding and never its
 * sentence: the severity, the class, where in the work it points and what it
 * is held against. The sentence can quote the code under review, so it stays
 * in the file, and the record names the line it is on.
 *
 * Nothing here routes. A step's exit is still the only thing the controller
 * acts on; a dropped finding is recorded as dropped and changes no verdict.
 */

import { FINDING_SEVERITIES, type FindingRecord, type FindingSeverity } from "../contracts/finding.js";
import type { LedgerEventRecord } from "../contracts/ledger.js";

export { FINDING_SEVERITIES, type FindingRecord, type FindingSeverity };

export const isBlocking = (severity: FindingSeverity): boolean => severity === "blocker" || severity === "major";

export interface ParsedFindings {
  findings: FindingRecord[];
  /** Earlier findings the step says are resolved. */
  resolved: number;
  /** Places the step says a person's note and the node's spec disagree. */
  noteConflicts: number;
  /** What was refused and why, by line. */
  dropped: string[];
}

const TAG = /^\s*[-*]\s*\[([a-z-]+)\]\s*(?:\[([^\]]+)\]\s*)?(.*)$/i;

/**
 * Read a findings file. A finding is a list line that opens with its severity
 * in brackets, then its class in brackets when the engagement declares classes:
 *
 *   - [major] [test-honesty] src/Loan.kt:40 against slices/my-loans.md:22: the test asserts nothing
 *   - [blocker] the doc says X but Y stands (cite: slices/my-loans.md:31; toolshed/shape/loan-id)
 *
 * Anything else in the file is prose and is passed over. A finding that cites
 * nothing is dropped, and so is one with no class, or a class the engagement
 * does not declare, when `classes` is given.
 */
export function parseFindings(body: string, classes?: readonly string[]): ParsedFindings {
  const out: ParsedFindings = { findings: [], resolved: 0, noteConflicts: 0, dropped: [] };
  body.split("\n").forEach((text, i) => {
    const m = TAG.exec(text);
    if (!m) return;
    const line = i + 1;
    const tag = m[1]!.toLowerCase();
    if (tag === "resolved") return void (out.resolved += 1);
    if (tag === "note-conflict") return void (out.noteConflicts += 1);
    if (!(FINDING_SEVERITIES as readonly string[]).includes(tag)) return; // a bracketed word that is not a severity: prose
    const severity = tag as FindingSeverity;
    const cls = m[2]?.trim().toLowerCase();
    const rest = m[3] ?? "";
    const drop = (why: string) => void out.dropped.push(`line ${line} [${severity}]: ${why}`);

    let at: string | undefined;
    let against: string | undefined;
    const held = /^(.*?)\s+against\s+(.+?):\s/.exec(`${rest} `);
    const cited = /\(cite:\s*([^)]+)\)/i.exec(rest);
    if (held && held[2]!.trim()) {
      at = held[1]!.trim() || undefined;
      against = held[2]!.trim();
    } else if (cited && cited[1]!.trim()) {
      against = cited[1]!.trim();
    }
    if (!against) return drop("cites nothing: a finding names the spec line or the rule it is held against");
    if (classes) {
      if (!cls) return drop(`no class: one of ${classes.join(", ")}`);
      if (!classes.includes(cls)) return drop(`class "${cls}" is not one of the engagement's finding classes (${classes.join(", ")})`);
    }
    out.findings.push({ severity, ...(cls ? { class: cls } : {}), ...(at ? { at: clip(at) } : {}), against: clip(against), line });
  });
  return out;
}

/** A citation is a path, a line and perhaps a section name. Anything longer is a sentence, and sentences stay in the file. */
const clip = (text: string): string => (text.length > 160 ? `${text.slice(0, 159)}…` : text);

// ---- what the findings add up to ----

export interface ClassFindings {
  class: string;
  findings: number;
  blocker: number;
  major: number;
  minor: number;
  modelGap: number;
  /** Nodes with at least one finding of this class. */
  nodes: string[];
  /** Passes in which this class had a blocker or a major: each one sent the work back. */
  failedPasses: number;
  /** Findings the same step had already made on the same node, against the same citation, on its pass before. */
  raisedAgain: number;
  /** Which steps found them. */
  bySteps: Record<string, number>;
}

export interface CitedMoreThanOnce {
  against: string;
  class: string;
  times: number;
  nodes: string[];
}

export interface PersonsNote {
  at: string;
  node: string;
  kind: "reopened" | "rejected";
  note: string;
}

export interface FindingsReport {
  /** Passes that handed in a findings file, and how many of them found nothing. */
  passes: number;
  clean: number;
  total: { findings: number; blocker: number; major: number; minor: number; modelGap: number; resolved: number; noteConflicts: number; dropped: number };
  /** Most costly first: by passes failed, then by count. */
  classes: ClassFindings[];
  /** A rule or spec line cited on more than one node: what a check or a contract line would answer once. */
  recurring: CitedMoreThanOnce[];
  dropped: Array<{ node: string; step: string; why: string }>;
  /** What a person wrote when reopening a node or refusing it at a gate: a correction no finding made. */
  notes: PersonsNote[];
}

const NO_CLASS = "(no class)";
/** Two citations of one rule differ in spacing and case before they differ in meaning. */
const normal = (cite: string): string => cite.toLowerCase().replace(/\s+/g, " ").trim();

export function findingsReport(events: readonly LedgerEventRecord[]): FindingsReport {
  const classes = new Map<string, ClassFindings>();
  const cited = new Map<string, { against: string; class: string; times: number; nodes: Set<string> }>();
  /** What each step found on each node on its pass before. */
  const before = new Map<string, Set<string>>();
  const report: FindingsReport = {
    passes: 0,
    clean: 0,
    total: { findings: 0, blocker: 0, major: 0, minor: 0, modelGap: 0, resolved: 0, noteConflicts: 0, dropped: 0 },
    classes: [],
    recurring: [],
    dropped: [],
    notes: [],
  };

  for (const { at, event } of events) {
    if (event.kind === "reopened") {
      // The controller reopens too; only a person's words are a correction. An overrule's rerun is the ruling's, and is on `percheron decisions`.
      const human = event.by ? event.by.id.startsWith("human/") : !event.summary.startsWith("ruling session");
      if (human) report.notes.push({ at, node: event.nodeKey, kind: "reopened", note: event.summary });
      continue;
    }
    if (event.kind === "gate-rejected") {
      report.notes.push({ at, node: event.nodeKey, kind: "rejected", note: event.summary });
      continue;
    }
    if (event.kind !== "found") continue;

    report.passes += 1;
    if (event.findings.length === 0) report.clean += 1;
    report.total.resolved += event.resolved ?? 0;
    report.total.noteConflicts += event.noteConflicts ?? 0;
    for (const why of event.dropped ?? []) {
      report.total.dropped += 1;
      report.dropped.push({ node: event.nodeKey, step: event.stepId, why });
    }

    const key = `${event.nodeKey}/${event.stepId}`;
    const earlier = before.get(key) ?? new Set<string>();
    const now = new Set<string>();
    const failedHere = new Set<string>();
    for (const f of event.findings) {
      const cls = f.class ?? NO_CLASS;
      const c = classes.get(cls) ?? { class: cls, findings: 0, blocker: 0, major: 0, minor: 0, modelGap: 0, nodes: [], failedPasses: 0, raisedAgain: 0, bySteps: {} };
      const tally = f.severity === "model-gap" ? "modelGap" : f.severity;
      c.findings += 1;
      c[tally] += 1;
      report.total.findings += 1;
      report.total[tally] += 1;
      if (!c.nodes.includes(event.nodeKey)) c.nodes.push(event.nodeKey);
      c.bySteps[event.stepId] = (c.bySteps[event.stepId] ?? 0) + 1;
      if (isBlocking(f.severity)) failedHere.add(cls);
      const same = `${cls}\u0000${normal(f.against)}`;
      if (earlier.has(same)) c.raisedAgain += 1;
      now.add(same);
      classes.set(cls, c);

      const seen = cited.get(same) ?? { against: f.against, class: cls, times: 0, nodes: new Set<string>() };
      // The same finding raised again on one node is one citation, not two.
      if (!earlier.has(same)) seen.times += 1;
      seen.nodes.add(event.nodeKey);
      cited.set(same, seen);
    }
    for (const cls of failedHere) classes.get(cls)!.failedPasses += 1;
    before.set(key, now);
  }

  report.classes = [...classes.values()].sort((a, b) => b.failedPasses - a.failedPasses || b.findings - a.findings || a.class.localeCompare(b.class));
  report.recurring = [...cited.values()]
    .filter((c) => c.nodes.size > 1)
    .map((c) => ({ against: c.against, class: c.class, times: c.times, nodes: [...c.nodes].sort() }))
    .sort((a, b) => b.nodes.length - a.nodes.length || b.times - a.times || a.against.localeCompare(b.against));
  return report;
}
