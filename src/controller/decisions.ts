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
  type Precedent,
  type Ruling,
} from "../contracts/decision.js";
import type { LedgerEventRecord, NodePipelineState, UpstreamSnapshot, UpstreamSource } from "../contracts/ledger.js";

export interface DecisionState {
  /** The record as it stands now: after an overrule it carries the human's choice and the next version. */
  record: DecisionRecord;
  status: DecisionStatus;
  originNode: string;
  originStep: string;
  rulings: Ruling[];
}

export type DecisionIndex = Map<string, DecisionState>;

export const versionOf = (ref: Ref): number => Number(ref.version ?? "1") || 1;

/**
 * Take one step's batch of decisions into the index and return the records as
 * they should be stored. The rules:
 *  - a decision a human has ruled on is not replaced by an agent's rerun;
 *  - a rerun that makes the same choice keeps the version, a different choice
 *    raises it (work that consumed the old one is now stale);
 *  - a decision this step made before and does not name again stays in force.
 *    The first feature run lost 17 live decisions from the review queue to
 *    the opposite rule: a rerun that revises a doc keeps its earlier choices
 *    without restating them;
 *  - an unruled decision this step explicitly withdraws is superseded.
 */
export function admit(index: DecisionIndex, nodeKey: string, stepId: string, incoming: DecisionRecord[], withdrawn: string[] = []): DecisionRecord[] {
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
    if (withdrawn.includes(st.record.ref.id)) st.status = "superseded";
  }
  return stored;
}

export function foldDecisions(events: LedgerEventRecord[]): DecisionIndex {
  const index: DecisionIndex = new Map();
  for (const { event } of events) {
    if (event.kind === "decided") {
      admit(index, event.nodeKey, event.stepId, event.decisions, event.withdrawn);
    } else if (event.kind === "ruled") {
      const st = index.get(event.ruling.decision.id);
      if (!st) continue;
      st.rulings.push(event.ruling);
      if (event.ruling.outcome === "overrule" && event.ruling.replacementChoice) {
        const added = event.ruling.replacementOption;
        st.record = {
          ...st.record,
          ...(added && !st.record.options.some((o) => o.id === added.id) ? { options: [...st.record.options, added] } : {}),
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
 * by the nodes it depends on, and any made for a scope wider than one node.
 * `reach` says how far back "depends on" goes: `direct` is the nodes named in
 * `dependsOn`, `upstream` is everything behind them as well.
 */
export function visibleTo(index: DecisionIndex, graph: WorkGraph, nodeKey: string, reach: "direct" | "upstream" = "direct"): DecisionState[] {
  const upstream = reach === "upstream" ? upstreamOf(graph, nodeKey) : new Set(graph.nodes.find((n) => n.key === nodeKey)?.dependsOn ?? []);
  return [...index.values()]
    .filter((st) => st.status !== "superseded")
    .filter((st) => st.originNode === nodeKey || upstream.has(st.originNode) || st.record.scope.level !== "node")
    .sort((a, b) => a.record.ref.id.localeCompare(b.record.ref.id));
}

export function manifestOf(states: DecisionState[], precedents: Precedent[] = []): InputManifest {
  return {
    decisions: states.map((st) => ({ kind: "decision", id: st.record.ref.id, version: st.record.ref.version ?? "1" })),
    ...(precedents.length ? { precedents: precedents.map((p) => ({ ...p.ref })) } : {}),
  };
}

/**
 * The precedents in force, from the ledger alone.
 *  - A ruling made class-wide is a case precedent: what a person decided once
 *    on this kind of question, and why. The latest class-wide ruling on a
 *    decision is the one that counts.
 *  - A rule a person wrote and ratified is a standing rule, until retired.
 * Standing rules come first; within each kind, by class.
 */
export function foldPrecedents(events: LedgerEventRecord[], index: DecisionIndex = foldDecisions(events)): Precedent[] {
  const standing = new Map<string, Precedent>();
  const ratified = new Set<string>();
  const retired = new Set<string>();
  const cases = new Map<string, Precedent>();
  for (const { event } of events) {
    if (event.kind === "rule-proposed") standing.set(event.rule.ref.id, event.rule);
    else if (event.kind === "rule-ratified") ratified.add(event.rule.id);
    else if (event.kind === "rule-retired") retired.add(event.rule.id);
    else if (event.kind === "ruled" && event.ruling.effect === "class-in-scope") {
      const st = index.get(event.ruling.decision.id);
      if (!st) continue;
      const r = event.ruling;
      const chosenId = r.outcome === "overrule" && r.replacementChoice ? r.replacementChoice : st.record.choice;
      const chosen = [...st.record.options, ...(r.replacementOption ? [r.replacementOption] : [])].find((o) => o.id === chosenId);
      cases.set(st.record.ref.id, {
        ref: { kind: "rule", id: `${st.record.ref.id}#case` },
        class: st.record.class,
        scope: { level: "engagement", ref: { kind: "engagement", id: st.record.ref.id.split("/")[0] ?? "" } },
        statement:
          `Asked "${st.record.question}", a person ruled: ${chosen?.text ?? chosenId}.` +
          (r.reason ? ` ${r.outcome === "confirm-with-exception" ? "Exception" : "Reason"}: ${r.reason}` : ""),
        turnedOn: [st.record.question],
        support: {
          rulings: [{ ...r.ref }],
          confirm: Number(r.outcome === "confirm"),
          overrule: Number(r.outcome === "overrule"),
          exception: Number(r.outcome === "confirm-with-exception"),
        },
        authority: "case",
        validFrom: r.ruledAt,
      });
    }
  }
  const byClass = (a: Precedent, b: Precedent) => a.class.localeCompare(b.class) || a.ref.id.localeCompare(b.ref.id);
  return [
    ...[...standing.values()].filter((p) => ratified.has(p.ref.id) && !retired.has(p.ref.id)).sort(byClass),
    ...[...cases.values()].sort(byClass),
  ];
}

/** The file an agent reads: the house rules, then what was ruled on earlier questions of each kind. */
export function renderPrecedents(precedents: Precedent[], here?: string): string {
  const elsewhere = (p: Precedent) => (here !== undefined && p.scope.ref.id !== here ? { from: p.scope.ref.id } : {});
  return JSON.stringify(
    {
      note:
        "Precedents for this work. A `standing` rule was written and ratified by a person: follow it, and do not record a decision on a question it answers. " +
        "A rule with `from` was ratified in that other engagement, for the same class of question: it holds here too unless something about this work makes it not fit, " +
        "in which case record a decision, cite the rule in its basis, and say what differs. " +
        "A `case` is what a person ruled on one earlier question of that class: follow it when your question is the same kind; " +
        "if yours differs in a way that matters, record a decision, cite the case in its basis, and say what differs. " +
        "A rule marked `everyClass` answers its question under whatever class you would have recorded it.",
      precedents: precedents.map((p) => ({ id: p.ref.id, authority: p.authority, class: p.class, ...(p.everyClass ? { everyClass: true } : {}), statement: p.statement, ...elsewhere(p) })),
    },
    null,
    2,
  );
}

export interface ClassRate {
  class: string;
  decisions: number;
  unruled: number;
  confirm: number;
  exception: number;
  overrule: number;
  /** Filed as applying a standing rule and never opened by a person. Not part of the rate. */
  byRule: number;
  /** Overrules over decisions a person ruled on; null when there are none. Exceptions are not overrules. */
  overruleRate: number | null;
}

/**
 * The measure of whether agents are deciding better: per decision class, how
 * the latest ruling by a person on each decision came out. Superseded
 * decisions are left out, and so are decisions filed under a standing rule
 * that no person has looked at: counting those would let the rate fall just
 * because agents cite rules. A class nobody has ruled on has no rate, which
 * is different from zero.
 */
export function classRates(index: DecisionIndex): ClassRate[] {
  const out = new Map<string, ClassRate>();
  for (const st of index.values()) {
    if (st.status === "superseded") continue;
    const r = out.get(st.record.class) ?? { class: st.record.class, decisions: 0, unruled: 0, confirm: 0, exception: 0, overrule: 0, byRule: 0, overruleRate: null };
    r.decisions += 1;
    const last = st.rulings.filter((u) => u.via !== "standing-rule").at(-1);
    if (!last && st.rulings.length) r.byRule += 1;
    else if (!last) r.unruled += 1;
    else if (last.outcome === "confirm") r.confirm += 1;
    else if (last.outcome === "confirm-with-exception") r.exception += 1;
    else r.overrule += 1;
    out.set(st.record.class, r);
  }
  for (const r of out.values()) {
    const ruled = r.confirm + r.exception + r.overrule;
    r.overruleRate = ruled ? r.overrule / ruled : null;
  }
  return [...out.values()].sort((a, b) => b.decisions - a.decisions || a.class.localeCompare(b.class));
}

/**
 * The file an agent reads: what is settled, and who settled it. `self` is the
 * node and step being dispatched: its own earlier decisions are marked so a
 * rerun reuses their keys instead of recording the same question twice.
 */
export function renderInForce(states: DecisionState[], self?: { nodeKey: string; stepId: string }): string {
  const mine = (st: DecisionState) => !!self && st.originNode === self.nodeKey && st.originStep === self.stepId;
  return JSON.stringify(
    {
      note:
        "Decisions in force for this work. Treat each as settled. One a human has ruled on must not be re-decided; " +
        "if you believe it is wrong, say so in your report and carry on with it. " +
        "An entry marked `yours` is one this step recorded on an earlier attempt: if you face that question again and no person has ruled on it, " +
        "record it under the same `key`; do not invent a new key for it. " +
        "`madeAt` is the node whose work the decision was made in: words like \"here\" or \"this doc\" in it mean that node's work, not yours. " +
        "`wrongIf` is what its maker said would show the choice to be wrong: if your work meets that, follow the decision all the same and say what you met in your report.",
      decisions: states.map((st) => {
        const last = st.rulings.at(-1);
        return {
          id: st.record.ref.id,
          ...(mine(st) ? { yours: true, key: st.record.ref.id.split("/").at(-1) } : {}),
          madeAt: st.originNode,
          version: st.record.ref.version,
          class: st.record.class,
          question: st.record.question,
          choice: st.record.choice,
          choiceText: st.record.options.find((o) => o.id === st.record.choice)?.text ?? "",
          ...(st.record.wrongIf ? { wrongIf: st.record.wrongIf } : {}),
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
    // A node already sent back and waiting to rerun has started: it has work that rests on the decision.
    return !!s && (s.stepId !== null || s.terminal !== undefined || (s.generation ?? 0) > 0);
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

// ----- an earlier engagement this one builds on -----

/** One earlier engagement as this one sees it: what stands there now. */
export interface Imported {
  engagement: string;
  mode: UpstreamSource["decisions"];
  wait: UpstreamSource["wait"];
  /** Decisions that stand: not superseded, and made by a node still in that engagement's plan. */
  states: DecisionState[];
  precedents: Precedent[];
  nodes: Map<string, NodePipelineState>;
  liveNodes: Set<string>;
}

export function foldUpstream(source: Pick<UpstreamSource, "engagement" | "decisions" | "wait">, snap: UpstreamSnapshot): Imported {
  const index = foldDecisions(snap.events);
  const liveNodes = new Set(snap.liveNodes);
  return {
    engagement: source.engagement,
    mode: source.decisions,
    wait: source.wait,
    states: [...index.values()]
      .filter((st) => st.status !== "superseded" && liveNodes.has(st.originNode))
      .sort((a, b) => a.record.ref.id.localeCompare(b.record.ref.id)),
    precedents: foldPrecedents(snap.events, index),
    nodes: new Map(snap.nodes.map((n) => [n.nodeKey, n])),
    liveNodes,
  };
}

/** The earlier engagement's decisions a task on this node is handed. */
export function importedFor(imp: Imported, nodeKey: string): DecisionState[] {
  if (imp.mode === "all") return imp.states;
  return imp.states.filter((st) => st.originNode === nodeKey || st.record.scope.level !== "node");
}

/**
 * Why this node may not start yet, as far as one earlier engagement goes; empty
 * when it may. Work there counts as finished when its node is done or parked
 * at a human gate: a stage commonly starts while the one before it waits for
 * its merge. With `wait: ruled`, every decision the node would be handed also
 * needs a ruling.
 */
export function upstreamBlockers(imp: Imported, nodeKey: string): string[] {
  const why: string[] = [];
  const relevant = imp.mode === "all" ? [...imp.liveNodes] : imp.liveNodes.has(nodeKey) ? [nodeKey] : [];
  for (const key of relevant) {
    const s = imp.nodes.get(key);
    if (s?.terminal === "done" || s?.parked) continue;
    why.push(`${imp.engagement}/${key} is ${s?.terminal === "escalated" ? "escalated" : s && (s.stepId !== null || (s.generation ?? 0) > 0) ? "still being worked on" : "not started"}`);
  }
  if (imp.wait === "ruled") {
    const unruled = importedFor(imp, nodeKey).filter((st) => st.rulings.length === 0);
    if (unruled.length) why.push(`${unruled.length} decision(s) in ${imp.engagement} have no ruling (first: ${unruled[0]!.record.ref.id})`);
  }
  return why;
}

/** For each node, the highest version of each handed-over decision it has already been sent back for. */
export function acknowledgedVersions(events: LedgerEventRecord[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const { event } of events) {
    if (event.kind !== "inputs-changed") continue;
    const forNode = out.get(event.nodeKey) ?? new Map<string, number>();
    for (const ref of event.decisions) forNode.set(ref.id, Math.max(forNode.get(ref.id) ?? 0, versionOf(ref)));
    out.set(event.nodeKey, forNode);
  }
  return out;
}

/**
 * The handed-over decisions whose version has risen since this node was last
 * dispatched with them: its work rests on a choice that no longer stands.
 */
export function changedInputs(nodeKey: string, events: LedgerEventRecord[], imported: Imported[]): DecisionState[] {
  const consumed = consumedVersions(events).get(nodeKey);
  if (!consumed) return [];
  const out: DecisionState[] = [];
  for (const imp of imported) {
    for (const st of imp.states) {
      const seen = consumed.get(st.record.ref.id);
      if (seen !== undefined && versionOf(st.record.ref) > seen) out.push(st);
    }
  }
  return out;
}

/** One line of rerun feedback for a handed-over decision that changed. */
export function renderChanged(st: DecisionState): string {
  const last = st.rulings.at(-1);
  const text = st.record.options.find((o) => o.id === st.record.choice)?.text ?? st.record.choice;
  return (
    `decision ${st.record.ref.id} ("${st.record.question}") now says "${text}".` +
    (last?.outcome === "overrule" ? ` A person ruled so${last.reason ? `. Reason: ${last.reason}` : ""}.` : "")
  );
}

/** Own precedents and those of earlier engagements as one list: standing rules first, each id once. */
export function mergePrecedents(own: Precedent[], imported: Precedent[]): Precedent[] {
  const seen = new Set<string>();
  const all = [...own, ...imported].filter((p) => (seen.has(p.ref.id) ? false : (seen.add(p.ref.id), true)));
  return [...all.filter((p) => p.authority === "standing"), ...all.filter((p) => p.authority !== "standing")];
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
  /** Standing rules in force, for checking an `applies` claim. `everyClass`: the rule says it holds whatever the decision's class. */
  rules?: Array<{ id: string; class: string; everyClass?: boolean }>;
  now: string;
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/**
 * Turn what the agent wrote into records, refusing what does not qualify. A
 * refusal names the entry and the reason; nothing is repaired by guessing.
 */
export function normalizeDecisions(raw: unknown[], ctx: NormalizeContext): { records: DecisionRecord[]; dropped: string[]; withdrawn: string[] } {
  const records: DecisionRecord[] = [];
  const dropped: string[] = [];
  const withdrawn: string[] = [];
  const seen = new Set<string>();
  raw.forEach((entry, i) => {
    const r = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const label = isStr(r["key"]) ? r["key"] : `#${i + 1}`;
    const drop = (why: string) => void dropped.push(`${label}: ${why}`);
    if (!isStr(r["key"]) || !/^[a-z0-9][a-z0-9._-]*$/.test(r["key"])) return drop("`key` must be a slug (lowercase letters, digits, . _ -)");
    // An earlier decision the step no longer makes: the question went away.
    if (r["withdrawn"] === true) return void withdrawn.push(`${ctx.engagement}/${ctx.nodeKey}/${r["key"]}`);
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
    // A claim to be applying a standing rule is kept only when that rule is in force for this
    // class, or was written to hold across classes (one mechanism turns up under several).
    let applies: string | undefined;
    if (r["applies"] !== undefined) {
      const rule = (ctx.rules ?? []).find((x) => x.id === r["applies"]);
      if (rule && (rule.class === r["class"] || rule.everyClass)) applies = rule.id;
      else dropped.push(`${label}: \`applies\` names no standing rule in force for class "${r["class"]}"; the decision is kept and goes to review`);
    }
    seen.add(r["key"]);
    records.push({
      ...(applies ? { applies: { kind: "rule" as const, id: applies } } : {}),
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
      ...(isStr(r["wrongIf"]) ? { wrongIf: r["wrongIf"].trim().slice(0, 400) } : {}),
      claimedDependents: (Array.isArray(r["dependents"]) ? (r["dependents"] as unknown[]) : [])
        .filter(isStr)
        .map((d) => ({ kind: "node" as const, id: `${ctx.engagement}/${d}` })),
      madeBy: { role: ctx.role, ...(ctx.model ? { model: ctx.model } : {}), run: ctx.run },
      decidedAt: ctx.now,
    });
  });
  return { records, dropped, withdrawn };
}
