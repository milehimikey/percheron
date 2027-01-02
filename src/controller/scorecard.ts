/**
 * The scorecard: what an engagement's work cost, how often it was sent back,
 * how long it waited and on what, and how often a person had to act, read
 * from the ledger and nothing else.
 *
 * It is a set of measures, never one number: a single score hides which part
 * moved. Every measure is counted from events the controller wrote, so two
 * reads of one ledger give the same card. Nothing routes on any of it.
 *
 * Measures are kept per node and added up twice: by the node's group (for em,
 * the storyline) and for the engagement. The group is the unit a person hands
 * over; the gate is where a person assesses. `nodesPerAssessment` is the first
 * over the second: how much finished work each act of assessment let through.
 *
 * What is not here: review findings by kind, which `findings.ts` adds up,
 * and defects found after a node merged, which the ledger does not hold.
 */

import type { LedgerEventRecord, NodePipelineState } from "../contracts/ledger.js";
import { classRates, foldDecisions } from "./decisions.js";

/** What a person did on a node. The first two are designed into the pipeline; the other three are not. */
export interface Touches {
  /** Gates a person cleared: a merge, a sign-off. A gate the controller clears itself is not counted. */
  gates: number;
  /** Decisions a person confirmed, with or without an exception. */
  rulings: number;
  /** Times a person reopened the node or put it back at a step. */
  reopens: number;
  /** Times a person refused the node at a gate. */
  rejects: number;
  /** Decisions made on this node that a person overruled. */
  overrules: number;
}

export type NodeStanding = "done" | "adopted" | "escalated" | "parked" | "running" | "not started";

export interface NodeScore {
  node: string;
  group?: string;
  /** `adopted`: finished before this engagement ran anything on it, so it has no measures of its own. */
  state: NodeStanding;
  /** Done with no loop-back, no rerun and no refusal. Null until the node is done, and for an adopted node. */
  firstPass: boolean | null;
  /** Loop-backs taken, over every reopen generation. */
  sentBack: number;
  /** Times the node went back to the start of the pipeline: a reopen, an overrule, a changed input. */
  reruns: number;
  /** Per step, the verdicts that were not a pass: a failed check, an agent exit of `failed` or `blocked`. */
  notDoneBy: Record<string, number>;
  runs: number;
  runsNotDone: number;
  usd: number;
  /** Spend on runs dispatched after the first pass: in a later round, or after a reopen. */
  reworkUsd: number;
  /** First dispatch to done. Null until done. */
  leadMs: number | null;
  /** Time agents ran, added up: members of a parallel group both count. */
  agentMs: number;
  /** Time checks ran. Null when the ledger's check events carry no duration. */
  checkMs: number | null;
  /** Time parked at gates that have since been cleared or refused. */
  gateWaitMs: number;
  touches: Touches;
  escalations: number;
  flakes: number;
  /** What the node's checks last reported, as `<step>.<name>`. A later pass replaces an earlier one. */
  measures: Record<string, number>;
}

/** One measure over the nodes that have it: the latest value from each. */
export interface MeasureSummary {
  measure: string;
  nodes: number;
  mean: number;
  min: number;
  max: number;
  /** The node with the lowest value. */
  lowest: string;
}

export interface Rollup {
  name: string;
  nodes: number;
  done: number;
  escalated: number;
  /** Of the nodes this engagement took to done, the share that got there first time. Null when there are none. */
  firstPassRate: number | null;
  sentBack: number;
  reruns: number;
  runs: number;
  runsNotDone: number;
  usd: number;
  /** Spend over nodes taken to done. Null when there are none. */
  usdPerDone: number | null;
  reworkUsd: number;
  /** Median over the nodes taken to done. */
  medianLeadMs: number | null;
  agentMs: number;
  checkMs: number | null;
  gateWaitMs: number;
  /** Gates cleared and decisions confirmed. */
  plannedTouches: number;
  /** Reopens, refusals and overrules. */
  unplannedTouches: number;
  /** Nodes taken to done per gate a person cleared: the batch. Null when no gate was cleared. */
  nodesPerAssessment: number | null;
  escalations: number;
  flakes: number;
}

export interface RoleCost {
  role: string;
  model?: string;
  runs: number;
  notDone: number;
  usd: number;
  /** Mean time from dispatch to exit. */
  meanMs: number | null;
}

export interface Scorecard {
  total: Rollup;
  /** One per group, largest first. Nodes with no group are under `(no group)`; absent when no node has one. */
  groups: Rollup[];
  nodes: NodeScore[];
  roles: RoleCost[];
  /** What check steps measured, by name. Empty when no check reports a measure. */
  measures: MeasureSummary[];
  /** `noWrongIf`: decisions standing that do not say what would prove them wrong. Shown, never acted on. */
  decisions: { ruled: number; overruled: number; overruleRate: number | null; unruled: number; noWrongIf: number };
}

export interface ScorecardInput {
  events: readonly LedgerEventRecord[];
  states: readonly NodePipelineState[];
  /** The graph as it stands. A node with no state has not started. */
  nodes: ReadonlyArray<{ key: string; group?: string }>;
  /** Gate steps the controller clears by itself (`decisions-ruled`): clearing one is not a person's act. */
  selfClearingGates?: ReadonlySet<string>;
}

const NO_GROUP = "(no group)";
const ms = (from: string, to: string): number => Math.max(0, Date.parse(to) - Date.parse(from));

function blank(node: string, group: string | undefined): NodeScore {
  return {
    node,
    ...(group ? { group } : {}),
    state: "not started",
    firstPass: null,
    sentBack: 0,
    reruns: 0,
    notDoneBy: {},
    runs: 0,
    runsNotDone: 0,
    usd: 0,
    reworkUsd: 0,
    leadMs: null,
    agentMs: 0,
    checkMs: null,
    gateWaitMs: 0,
    touches: { gates: 0, rulings: 0, reopens: 0, rejects: 0, overrules: 0 },
    escalations: 0,
    flakes: 0,
    measures: {},
  };
}

export function scorecard(input: ScorecardInput): Scorecard {
  const selfClearing = input.selfClearingGates ?? new Set<string>();
  const groupOf = new Map(input.nodes.map((n) => [n.key, n.group]));
  const scores = new Map<string, NodeScore>();
  const score = (key: string): NodeScore => {
    let s = scores.get(key);
    if (!s) scores.set(key, (s = blank(key, groupOf.get(key))));
    return s;
  };
  for (const n of input.nodes) score(n.key);
  for (const st of input.states) score(st.nodeKey);

  // What is open per node while the events are read in order.
  const dispatched = new Map<string, { at: string; rework: boolean; role?: string; model?: string }>();
  const parkedAt = new Map<string, string>();
  const firstDispatch = new Map<string, string>();
  const lastVerdict = new Map<string, string>();
  /** Per node and generation, the highest round a dispatch was made in. */
  const rounds = new Map<string, Map<number, number>>();
  const timedChecks = new Set<string>();
  const roles = new Map<string, RoleCost & { ms: number; timed: number }>();

  for (const { at, event } of input.events) {
    switch (event.kind) {
      case "dispatched": {
        const s = score(event.nodeKey);
        const round = event.round ?? 0;
        const generation = event.generation ?? 0;
        if (!firstDispatch.has(s.node)) firstDispatch.set(s.node, at);
        const byGen = rounds.get(s.node) ?? new Map<number, number>();
        byGen.set(generation, Math.max(byGen.get(generation) ?? 0, round));
        rounds.set(s.node, byGen);
        dispatched.set(`${s.node}/${event.stepId}`, {
          at,
          rework: round > 0 || generation > 0,
          ...(event.role ? { role: event.role } : {}),
          ...(event.model ? { model: event.model } : {}),
        });
        break;
      }
      case "exited": {
        // An adopted state and a business transition are recorded as exits no agent made.
        if (event.stepId.startsWith("adopt:") || event.stepId.startsWith("business:")) break;
        const s = score(event.nodeKey);
        const open = dispatched.get(`${s.node}/${event.stepId}`);
        dispatched.delete(`${s.node}/${event.stepId}`);
        const usd = event.spend?.usd ?? 0;
        const notDone = event.exit === "failed" || event.exit === "blocked";
        s.runs += 1;
        s.usd += usd;
        if (open?.rework) s.reworkUsd += usd;
        if (open) s.agentMs += ms(open.at, at);
        if (notDone) {
          s.runsNotDone += 1;
          s.notDoneBy[event.stepId] = (s.notDoneBy[event.stepId] ?? 0) + 1;
        }
        lastVerdict.set(s.node, at);
        const role = open?.role ?? "(not recorded)";
        const key = `${role}\u0000${open?.model ?? ""}`;
        const r = roles.get(key) ?? { role, ...(open?.model ? { model: open.model } : {}), runs: 0, notDone: 0, usd: 0, meanMs: null, ms: 0, timed: 0 };
        r.runs += 1;
        r.usd += usd;
        if (notDone) r.notDone += 1;
        if (open) {
          r.ms += ms(open.at, at);
          r.timed += 1;
        }
        roles.set(key, r);
        break;
      }
      case "check": {
        const s = score(event.nodeKey);
        if (!event.pass) s.notDoneBy[event.stepId] = (s.notDoneBy[event.stepId] ?? 0) + 1;
        if (event.ms !== undefined) {
          s.checkMs = (s.checkMs ?? 0) + event.ms;
          timedChecks.add(s.node);
        }
        for (const [name, value] of Object.entries(event.measures ?? {})) s.measures[`${event.stepId}.${name}`] = value;
        lastVerdict.set(s.node, at);
        break;
      }
      case "gate-parked": {
        // A controller that resumes may park a node again at the gate it was already at: the wait began the first time.
        const key = `${event.nodeKey}/${event.stepId}`;
        if (!parkedAt.has(key)) parkedAt.set(key, at);
        break;
      }
      case "gate-cleared":
      case "gate-rejected": {
        const s = score(event.nodeKey);
        const key = `${s.node}/${event.stepId}`;
        const since = parkedAt.get(key);
        if (since) s.gateWaitMs += ms(since, at);
        parkedAt.delete(key);
        // A gate the forge refused (`failedOn`) is the controller's doing, recorded with `by`; a ledger older than `by` names nobody, and only a person could refuse then.
        if (event.kind === "gate-rejected") s.touches.rejects += event.by && !event.by.id.startsWith("human/") ? 0 : 1;
        else if (!selfClearing.has(event.stepId)) s.touches.gates += 1;
        lastVerdict.set(s.node, at);
        break;
      }
      case "reopened": {
        // The controller reopens too (a base that moved, an overrule's rerun): those are not a person's act here.
        // An overrule is counted once, as the ruling. A ledger older than `by` names nobody: the ruling session is told by its summary.
        const human = event.by ? event.by.id.startsWith("human/") : !event.summary.startsWith("ruling session");
        if (human) score(event.nodeKey).touches.reopens += 1;
        break;
      }
      case "escalated":
        score(event.nodeKey).escalations += 1;
        break;
      case "flaked":
        score(event.nodeKey).flakes += 1;
        break;
      default:
        break;
    }
  }

  const decisions = foldDecisions([...input.events]);
  for (const st of decisions.values()) {
    if (!scores.has(st.originNode)) continue;
    for (const ruling of st.rulings) {
      if (ruling.via === "standing-rule") continue; // filed under a rule: nobody acted
      const t = score(st.originNode).touches;
      if (ruling.outcome === "overrule") t.overrules += 1;
      else t.rulings += 1;
    }
  }

  const stateOf = new Map(input.states.map((st) => [st.nodeKey, st]));
  for (const s of scores.values()) {
    const st = stateOf.get(s.node);
    const byGen = rounds.get(s.node) ?? new Map<number, number>();
    // The round the node stands in counts too: a loop-back whose dispatch has not been made yet.
    if (st) byGen.set(st.generation ?? 0, Math.max(byGen.get(st.generation ?? 0) ?? 0, st.round));
    s.sentBack = [...byGen.values()].reduce((a, b) => a + b, 0);
    s.reruns = Math.max(0, ...byGen.keys());
    if (!timedChecks.has(s.node)) s.checkMs = null;
    if (!st) continue;
    if (st.terminal === "done") {
      s.state = s.runs === 0 && !firstDispatch.has(s.node) ? "adopted" : "done";
      if (s.state === "done") {
        s.firstPass = s.sentBack === 0 && s.reruns === 0 && s.touches.reopens === 0 && s.touches.rejects === 0;
        const from = firstDispatch.get(s.node);
        const to = lastVerdict.get(s.node);
        s.leadMs = from && to ? ms(from, to) : null;
      }
    } else if (st.terminal === "escalated") s.state = "escalated";
    else if (st.parked) s.state = "parked";
    else if (st.stepId !== null) s.state = "running";
  }

  const nodes = [...scores.values()].sort((a, b) => a.node.localeCompare(b.node));
  const grouped = new Map<string, NodeScore[]>();
  for (const s of nodes) grouped.set(s.group ?? NO_GROUP, [...(grouped.get(s.group ?? NO_GROUP) ?? []), s]);
  const hasGroups = nodes.some((s) => s.group);
  const rates = classRates(decisions);
  const ruled = rates.reduce((a, r) => a + r.confirm + r.exception + r.overrule, 0);
  const overruled = rates.reduce((a, r) => a + r.overrule, 0);
  const noWrongIf = [...decisions.values()].filter((st) => st.status !== "superseded" && !st.record.wrongIf).length;

  return {
    total: rollup("total", nodes),
    groups: hasGroups
      ? [...grouped].map(([name, members]) => rollup(name, members)).sort((a, b) => b.nodes - a.nodes || a.name.localeCompare(b.name))
      : [],
    nodes,
    roles: [...roles.values()]
      .map(({ ms: total, timed, ...r }) => ({ ...r, meanMs: timed ? Math.round(total / timed) : null }))
      .sort((a, b) => b.usd - a.usd || a.role.localeCompare(b.role)),
    measures: summarise(nodes),
    decisions: { ruled, overruled, overruleRate: ruled ? overruled / ruled : null, unruled: rates.reduce((a, r) => a + r.unruled, 0), noWrongIf },
  };
}

function summarise(nodes: readonly NodeScore[]): MeasureSummary[] {
  const by = new Map<string, Array<{ node: string; value: number }>>();
  for (const s of nodes) for (const [measure, value] of Object.entries(s.measures)) by.set(measure, [...(by.get(measure) ?? []), { node: s.node, value }]);
  return [...by]
    .map(([measure, values]) => {
      const lowest = values.reduce((a, b) => (b.value < a.value ? b : a));
      return {
        measure,
        nodes: values.length,
        mean: values.reduce((a, v) => a + v.value, 0) / values.length,
        min: lowest.value,
        max: Math.max(...values.map((v) => v.value)),
        lowest: lowest.node,
      };
    })
    .sort((a, b) => a.measure.localeCompare(b.measure));
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function rollup(name: string, members: readonly NodeScore[]): Rollup {
  const sum = (pick: (s: NodeScore) => number): number => members.reduce((a, s) => a + pick(s), 0);
  const done = members.filter((s) => s.state === "done");
  const gates = sum((s) => s.touches.gates);
  const usd = sum((s) => s.usd);
  const checks = members.filter((s) => s.checkMs !== null);
  return {
    name,
    nodes: members.length,
    done: done.length,
    escalated: members.filter((s) => s.state === "escalated").length,
    firstPassRate: done.length ? done.filter((s) => s.firstPass).length / done.length : null,
    sentBack: sum((s) => s.sentBack),
    reruns: sum((s) => s.reruns),
    runs: sum((s) => s.runs),
    runsNotDone: sum((s) => s.runsNotDone),
    usd,
    usdPerDone: done.length ? usd / done.length : null,
    reworkUsd: sum((s) => s.reworkUsd),
    medianLeadMs: median(done.flatMap((s) => (s.leadMs === null ? [] : [s.leadMs]))),
    agentMs: sum((s) => s.agentMs),
    checkMs: checks.length ? checks.reduce((a, s) => a + (s.checkMs ?? 0), 0) : null,
    gateWaitMs: sum((s) => s.gateWaitMs),
    plannedTouches: gates + sum((s) => s.touches.rulings),
    unplannedTouches: sum((s) => s.touches.reopens + s.touches.rejects + s.touches.overrules),
    nodesPerAssessment: gates ? done.length / gates : null,
    escalations: sum((s) => s.escalations),
    flakes: sum((s) => s.flakes),
  };
}

/** A duration a person reads at a glance: `41s`, `17m`, `2h 36m`. */
export function formatMs(value: number | null): string {
  if (value === null) return "n/a";
  const s = Math.round(value / 1000);
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}
