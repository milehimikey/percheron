/**
 * Decisions, folded from the ledger. Pure functions: no I/O, no clock unless
 * handed one. The controller calls these; the ledger's events are the only
 * source, so a fresh process computes the same answers.
 */

import type { Ref, WorkGraph } from "../contracts/core.js";
import {
  CONFIDENCE,
  REVERSIBILITY,
  type Citation,
  type DecisionOption,
  type DecisionRecord,
  type DecisionStatus,
  type InputManifest,
  type Ruling,
} from "../contracts/decision.js";
import type { LedgerEventRecord, NodePipelineState } from "../contracts/ledger.js";

export interface DecisionState {
  /** The record as it stands now: after an overrule it carries the human's choice and the next version. */
  record: DecisionRecord;
  status: DecisionStatus;
  originNode: string;
  originStep: string;
  rulings: Ruling[];
}

export type DecisionIndex = Map<string, DecisionState>;

const versionOf = (ref: Ref): number => Number(ref.version ?? "1") || 1;

/**
 * Take one step's batch of decisions into the index and return the records as
 * they should be stored. The rules:
 *  - a decision a human has ruled on is not replaced by an agent's rerun;
 *  - a rerun that makes the same choice keeps the version, a different choice
 *    raises it (work that consumed the old one is now stale);
 *  - an unruled decision this step made before and no longer makes is superseded.
 */
export function admit(index: DecisionIndex, nodeKey: string, stepId: string, incoming: DecisionRecord[]): DecisionRecord[] {
  const stored: DecisionRecord[] = [];
  const named = new Set<string>();
  for (const rec of incoming) {
    named.add(rec.ref.id);
    const existing = index.get(rec.ref.id);
    if (existing && existing.rulings.length > 0) continue; // the human's word stands
    let version = 1;
    if (existing) version = versionOf(existing.record.ref) + (existing.record.choice === rec.choice ? 0 : 1);
    const record: DecisionRecord = { ...rec, ref: { ...rec.ref, version: String(version) } };
    index.set(rec.ref.id, { record, status: "in-force", originNode: nodeKey, originStep: stepId, rulings: [] });
    stored.push(record);
  }
  for (const st of index.values()) {
    if (st.originNode !== nodeKey || st.originStep !== stepId) continue;
    if (named.has(st.record.ref.id) || st.rulings.length > 0 || st.status !== "in-force") continue;
    st.status = "superseded";
  }
  return stored;
}

export function foldDecisions(events: LedgerEventRecord[]): DecisionIndex {
  const index: DecisionIndex = new Map();
  for (const { event } of events) {
    if (event.kind === "decided") {
      admit(index, event.nodeKey, event.stepId, event.decisions);
    } else if (event.kind === "ruled") {
      const st = index.get(event.ruling.decision.id);
      if (!st) continue;
      st.rulings.push(event.ruling);
      if (event.ruling.outcome === "overrule" && event.ruling.replacementChoice) {
        st.record = {
          ...st.record,
          choice: event.ruling.replacementChoice,
          ref: { ...st.record.ref, version: String(versionOf(st.record.ref) + 1) },
        };
        st.status = "overruled";
      } else {
        st.status = "confirmed";
      }
    }
  }
  return index;
}

/** Every node `nodeKey` waits on, directly or through others. */
export function upstreamOf(graph: WorkGraph, nodeKey: string): Set<string> {
  const byKey = new Map(graph.nodes.map((n) => [n.key, n]));
  const seen = new Set<string>();
  const walk = (key: string) => {
    for (const dep of byKey.get(key)?.dependsOn ?? []) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      walk(dep);
    }
  };
  walk(nodeKey);
  return seen;
}

/**
 * The decisions a task on this node must treat as settled: its own, those made
 * upstream of it, and any made for a scope wider than one node.
 */
export function visibleTo(index: DecisionIndex, graph: WorkGraph, nodeKey: string): DecisionState[] {
  const upstream = upstreamOf(graph, nodeKey);
  return [...index.values()]
    .filter((st) => st.status !== "superseded")
    .filter((st) => st.originNode === nodeKey || upstream.has(st.originNode) || st.record.scope.level !== "node")
    .sort((a, b) => a.record.ref.id.localeCompare(b.record.ref.id));
}

export function manifestOf(states: DecisionState[]): InputManifest {
  return { decisions: states.map((st) => ({ kind: "decision", id: st.record.ref.id, version: st.record.ref.version ?? "1" })) };
}

/** The file an agent reads: what is settled, and who settled it. */
export function renderInForce(states: DecisionState[]): string {
  return JSON.stringify(
    {
      note:
        "Decisions in force for this work. Treat each as settled. One a human has ruled on must not be re-decided; " +
        "if you believe it is wrong, say so in your report and carry on with it.",
      decisions: states.map((st) => {
        const last = st.rulings.at(-1);
        return {
          id: st.record.ref.id,
          version: st.record.ref.version,
          class: st.record.class,
          question: st.record.question,
          choice: st.record.choice,
          choiceText: st.record.options.find((o) => o.id === st.record.choice)?.text ?? "",
          status: st.status,
          ...(last ? { ruling: { outcome: last.outcome, ...(last.reason ? { reason: last.reason } : {}) } } : {}),
        };
      }),
    },
    null,
    2,
  );
}

/** For each node, the highest version of each decision any of its dispatches was handed. */
export function consumedVersions(events: LedgerEventRecord[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const { event } of events) {
    if (event.kind !== "dispatched" || !event.inputs) continue;
    const forNode = out.get(event.nodeKey) ?? new Map<string, number>();
    for (const ref of event.inputs.decisions) {
      forNode.set(ref.id, Math.max(forNode.get(ref.id) ?? 0, versionOf(ref)));
    }
    out.set(event.nodeKey, forNode);
  }
  return out;
}

/**
 * The nodes whose work rests on an older version of this decision than the
 * one now in force: those handed it at dispatch, the node that made it, and
 * every started node downstream of either. Returned in graph order. Nodes
 * that have not started are left alone; they receive the current version when
 * they are dispatched.
 */
export function staleNodes(
  decision: DecisionState,
  graph: WorkGraph,
  events: LedgerEventRecord[],
  states: Map<string, NodePipelineState>,
): { direct: string[]; downstream: string[] } {
  const current = versionOf(decision.record.ref);
  const consumed = consumedVersions(events);
  const started = (key: string) => {
    const s = states.get(key);
    return !!s && (s.stepId !== null || s.terminal !== undefined);
  };
  const direct = new Set<string>();
  for (const node of graph.nodes) {
    const seen = consumed.get(node.key)?.get(decision.record.ref.id);
    if (seen !== undefined ? seen < current : node.key === decision.originNode) {
      if (started(node.key)) direct.add(node.key);
    }
  }
  const downstream = new Set<string>();
  for (const node of graph.nodes) {
    if (direct.has(node.key) || !started(node.key)) continue;
    const up = upstreamOf(graph, node.key);
    if ([...direct].some((d) => up.has(d))) downstream.add(node.key);
  }
  const order = (set: Set<string>) => graph.nodes.map((n) => n.key).filter((k) => set.has(k));
  return { direct: order(direct), downstream: order(downstream) };
}

const REV_RANK: Record<string, number> = { irreversible: 0, costly: 1, cheap: 2 };
const CONF_RANK: Record<string, number> = { low: 0, medium: 1, high: 2 };

/**
 * The review queue: unruled first, then by how hard the decision is to undo,
 * how many nodes consumed it, and how unsure the agent was.
 */
export function reviewOrder(index: DecisionIndex, events: LedgerEventRecord[]): Array<DecisionState & { consumers: number }> {
  const consumed = consumedVersions(events);
  const count = (id: string) => [...consumed.values()].filter((m) => m.has(id)).length;
  return [...index.values()]
    .map((st) => ({ ...st, consumers: count(st.record.ref.id) }))
    .sort(
      (a, b) =>
        Number(a.status !== "in-force") - Number(b.status !== "in-force") ||
        (REV_RANK[a.record.reversibility] ?? 9) - (REV_RANK[b.record.reversibility] ?? 9) ||
        b.consumers - a.consumers ||
        (CONF_RANK[a.record.confidence] ?? 9) - (CONF_RANK[b.record.confidence] ?? 9) ||
        a.record.ref.id.localeCompare(b.record.ref.id),
    );
}

// ----- the boundary: an agent's `decision` artifact -----

/** The first JSON list (bare, fenced, or under a `decisions` key) in the artifact; null when there is none. */
export function parseDecisionArtifact(text: string): unknown[] | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const firstBracket = Math.min(...[text.indexOf("["), text.indexOf("{")].filter((i) => i >= 0));
  const candidates = [fenced?.[1], text, Number.isFinite(firstBracket) ? text.slice(firstBracket) : undefined];
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(c.trim());
    } catch {
      continue;
    }
    if (Array.isArray(obj)) return obj;
    if (obj && typeof obj === "object" && Array.isArray((obj as Record<string, unknown>)["decisions"])) {
      return (obj as Record<string, unknown>)["decisions"] as unknown[];
    }
  }
  return null;
}

export interface NormalizeContext {
  engagement: string;
  nodeKey: string;
  role: string;
  model?: string;
  run: Ref;
  /** The spec's closed class set; absent means any class is accepted. */
  classes?: string[];
  now: string;
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/**
 * Turn what the agent wrote into records, refusing what does not qualify. A
 * refusal names the entry and the reason; nothing is repaired by guessing.
 */
export function normalizeDecisions(raw: unknown[], ctx: NormalizeContext): { records: DecisionRecord[]; dropped: string[] } {
  const records: DecisionRecord[] = [];
  const dropped: string[] = [];
  const seen = new Set<string>();
  raw.forEach((entry, i) => {
    const r = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const label = isStr(r["key"]) ? r["key"] : `#${i + 1}`;
    const drop = (why: string) => void dropped.push(`${label}: ${why}`);
    if (!isStr(r["key"]) || !/^[a-z0-9][a-z0-9._-]*$/.test(r["key"])) return drop("`key` must be a slug (lowercase letters, digits, . _ -)");
    if (seen.has(r["key"])) return drop("duplicate key in this batch");
    if (!isStr(r["class"])) return drop("missing `class`");
    if (ctx.classes && !ctx.classes.includes(r["class"])) return drop(`class "${r["class"]}" is not one of the engagement's decision classes (${ctx.classes.join(", ")})`);
    if (!isStr(r["question"])) return drop("missing `question`");
    const options: DecisionOption[] = [];
    for (const o of Array.isArray(r["options"]) ? (r["options"] as unknown[]) : []) {
      const oo = (o && typeof o === "object" ? o : {}) as Record<string, unknown>;
      if (!isStr(oo["id"]) || !isStr(oo["text"])) continue;
      options.push({ id: oo["id"], text: oo["text"], ...(isStr(oo["pro"]) ? { pro: oo["pro"] } : {}), ...(isStr(oo["con"]) ? { con: oo["con"] } : {}) });
    }
    if (options.length < 2) return drop("needs at least two `options`, each with an `id` and `text`");
    if (!isStr(r["choice"]) || !options.some((o) => o.id === r["choice"])) return drop("`choice` must be the id of one of the options");
    const basis: Citation[] = [];
    for (const b of Array.isArray(r["basis"]) ? (r["basis"] as unknown[]) : []) {
      if (isStr(b)) basis.push({ cite: b });
      else if (b && typeof b === "object" && isStr((b as Record<string, unknown>)["cite"])) {
        const bb = b as Record<string, unknown>;
        basis.push({ cite: bb["cite"] as string, ...(isStr(bb["note"]) ? { note: bb["note"] } : {}) });
      }
    }
    if (basis.length === 0) return drop("no `basis`: a decision must cite what it stands on");
    if (!(CONFIDENCE as readonly string[]).includes(r["confidence"] as string)) return drop(`\`confidence\` must be one of ${CONFIDENCE.join(", ")}`);
    if (!(REVERSIBILITY as readonly string[]).includes(r["reversibility"] as string)) return drop(`\`reversibility\` must be one of ${REVERSIBILITY.join(", ")}`);
    const level = r["scope"] === undefined ? "node" : r["scope"];
    if (level !== "node" && level !== "engagement") return drop("`scope` must be `node` or `engagement`");
    seen.add(r["key"]);
    records.push({
      ref: { kind: "decision", id: `${ctx.engagement}/${ctx.nodeKey}/${r["key"]}`, version: "1" },
      class: r["class"],
      scope:
        level === "node"
          ? { level, ref: { kind: "node", id: `${ctx.engagement}/${ctx.nodeKey}` } }
          : { level, ref: { kind: "engagement", id: ctx.engagement } },
      question: r["question"].trim(),
      options,
      choice: r["choice"] as string,
      basis,
      confidence: r["confidence"] as DecisionRecord["confidence"],
      reversibility: r["reversibility"] as DecisionRecord["reversibility"],
      claimedDependents: (Array.isArray(r["dependents"]) ? (r["dependents"] as unknown[]) : [])
        .filter(isStr)
        .map((d) => ({ kind: "node" as const, id: `${ctx.engagement}/${d}` })),
      madeBy: { role: ctx.role, ...(ctx.model ? { model: ctx.model } : {}), run: ctx.run },
      decidedAt: ctx.now,
    });
  });
  return { records, dropped };
}
