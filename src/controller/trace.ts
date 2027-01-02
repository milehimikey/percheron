/**
 * A ledger as the formal model reads it.
 *
 * `model/Node.tla` says which sequences of events the controller may write.
 * This turns a recorded ledger into such a sequence, with the pipeline it was
 * run under, so the model checker can read the ledger event by event and stop
 * at the first one the model does not allow (`model/check.sh trace`).
 *
 * It is a projection and nothing else: no rule about what the controller may
 * do lives here. Those are in the model, in one place. What this file decides
 * is only which ledger events are about a node's way through the pipeline
 * (the rest, such as decisions, rulings and findings, are left out) and what
 * each is called there.
 */

import type { LedgerEventRecord } from "../contracts/ledger.js";
import type { EngagementSpec } from "./spec.js";

const EXITS = ["done", "handoff", "blocked", "failed"] as const;

export interface TraceEvent {
  /** The event as Node.tla names it. */
  k: "dispatched" | "exited" | "judged" | "check" | "gate-parked" | "gate-cleared" | "gate-rejected" | "guard-exceeded" | "escalated" | "adopted" | "reopened" | "put-back" | "graph" | "lost";
  n: string;
  s: string;
  /** An exit, a check's outcome (`done`, `failed`), or who put a node back or refused it at a gate (`human`, `controller`). */
  x: string;
  /** For `graph`: what each node waits for. */
  deps?: Record<string, string[]>;
  /** Where the event is in the ledger, counted from 1. */
  seq: number;
  at: string;
}

export interface Trace {
  engagement: string;
  nodes: string[];
  steps: string[];
  kind: Record<string, string>;
  on: Record<string, Record<(typeof EXITS)[number], string>>;
  group: Record<string, string[]>;
  irreversible: string[];
  baseMoves: Record<string, { recheck: string[]; conflicts: string[] }>;
  /** The gates an observed fact may refuse (`acceptance.failedOn`). At any other, only a person can. */
  refusable: string[];
  entry: string;
  maxRounds: number;
  maxHops: number;
  maxConcurrent: number;
  events: TraceEvent[];
  /** Ledger events that name a step the pipeline does not have: the spec changed after they were written. */
  foreign: Array<{ seq: number; step: string }>;
  /**
   * Set when the pipeline was changed part-way through the ledger. The ledger
   * records that it changed and not what the routes were before, so events
   * written under the earlier pipeline cannot be checked against this one:
   * the trace begins at the change (`seq`), and the nodes that had started by
   * then (`unfollowed`) are not followed until they are sent back to the start.
   */
  respec?: { seq: number; at: string; unfollowed: string[] };
}

/** The pipeline as the model's constants. A route the spec leaves out is the one the controller takes. */
function pipelineOf(spec: EngagementSpec): Pick<Trace, "steps" | "kind" | "on" | "group" | "irreversible" | "baseMoves" | "refusable" | "entry" | "maxRounds" | "maxHops" | "maxConcurrent"> {
  const steps = spec.pipeline.steps;
  const on: Trace["on"] = {};
  const group: Trace["group"] = {};
  const baseMoves: Trace["baseMoves"] = {};
  for (const step of steps) {
    const routes = step.on as Partial<Record<string, string>>;
    // A human gate with no route goes on when cleared and stops when refused; a judge always goes on.
    const fallback = (exit: string): string => ((step.kind === "human" || step.kind === "judge") && exit === "done" ? "node-done" : "escalate");
    on[step.id] = Object.fromEntries(EXITS.map((exit) => [exit, routes[exit] ?? fallback(exit)])) as Trace["on"][string];
    const together = step.kind === "agent" && step.parallelWith?.length ? new Set([step.id, ...step.parallelWith]) : new Set([step.id]);
    group[step.id] = steps.filter((s) => together.has(s.id)).map((s) => s.id);
    const moves = step.kind === "human" ? step.whenBaseMoves : undefined;
    baseMoves[step.id] = {
      recheck: moves?.recheck ?? [],
      conflicts: moves?.conflicts && moves.conflicts !== "escalate" && moves.conflicts !== "node-done" ? [moves.conflicts] : [],
    };
  }
  return {
    steps: steps.map((s) => s.id),
    kind: Object.fromEntries(steps.map((s) => [s.id, s.kind])),
    on,
    group,
    irreversible: steps.filter((s) => s.kind === "check" && s.irreversible).map((s) => s.id),
    baseMoves,
    refusable: steps.filter((s) => s.kind === "human" && s.acceptance.failedOn).map((s) => s.id),
    entry: spec.pipeline.entry,
    maxRounds: spec.pipeline.guards.maxRounds,
    maxHops: spec.pipeline.guards.maxHops,
    maxConcurrent: spec.scheduling?.maxConcurrent ?? 4,
  };
}

export function traceOf(spec: EngagementSpec, records: readonly LedgerEventRecord[]): Trace {
  const pipeline = pipelineOf(spec);
  const known = new Set(pipeline.steps);
  const nodes = new Set<string>();
  const events: TraceEvent[] = [];
  const foreign: Trace["foreign"] = [];
  // The last change of pipeline: a `configured` event after the first. Before it, only the plan and who had started are kept.
  const configured = records.flatMap(({ event }, index) => (event.kind === "configured" ? [index] : []));
  const cut = configured.length > 1 ? configured.at(-1)! : -1;
  const started = new Set<string>();
  let plan: TraceEvent | undefined;
  records.forEach(({ at, event }, index) => {
    const seq = index + 1;
    if (index < cut) {
      if (event.kind === "graph-derived") {
        for (const node of event.nodes) nodes.add(node.key);
        plan = { k: "graph", n: "-", s: "-", x: "-", deps: Object.fromEntries(event.nodes.map((node) => [node.key, node.dependsOn])), seq, at };
      } else if ("nodeKey" in event && typeof event.nodeKey === "string" && ["dispatched", "exited", "check", "judged", "gate-parked", "gate-cleared", "gate-rejected", "guard-exceeded", "escalated", "reopened"].includes(event.kind)) {
        started.add(event.nodeKey);
        nodes.add(event.nodeKey);
      }
      return;
    }
    if (index === cut) {
      if (plan) events.push(plan);
      for (const n of [...started].sort()) events.push({ k: "lost", n, s: "-", x: "-", seq, at });
      return;
    }
    const put = (k: TraceEvent["k"], n: string, s = "-", x = "-") => {
      nodes.add(n);
      if (s !== "-" && !known.has(s)) foreign.push({ seq, step: s });
      events.push({ k, n, s, x, seq, at });
    };
    switch (event.kind) {
      case "graph-derived": {
        for (const node of event.nodes) nodes.add(node.key);
        events.push({ k: "graph", n: "-", s: "-", x: "-", deps: Object.fromEntries(event.nodes.map((node) => [node.key, node.dependsOn])), seq, at });
        return;
      }
      case "dispatched":
        return put("dispatched", event.nodeKey, event.stepId);
      case "exited":
        // Two things the controller writes as exits are not the end of a task:
        // a node taken as done because the provider says it is merged, and a
        // change of the provider's own state.
        if (event.stepId === "adopt:merged") return put("adopted", event.nodeKey);
        if (event.stepId.startsWith("business:")) return;
        return put("exited", event.nodeKey, event.stepId, event.exit);
      case "judged":
        return put("judged", event.nodeKey, event.stepId);
      case "check":
        return put("check", event.nodeKey, event.stepId, event.pass ? "done" : "failed");
      case "gate-parked":
      case "gate-cleared":
        return put(event.kind, event.nodeKey, event.stepId);
      case "gate-rejected":
        // Who refused: a person, unless the event names the controller (a fact the gate's `failedOn` lets refuse it).
        return put(event.kind, event.nodeKey, event.stepId, event.by?.id.startsWith("controller/") ? "controller" : "human");
      case "guard-exceeded":
      case "escalated":
        return put(event.kind, event.nodeKey);
      case "reopened":
        if (event.stepId) return put("put-back", event.nodeKey, event.stepId, event.by?.id.startsWith("controller/") ? "controller" : "human");
        return put("reopened", event.nodeKey);
      default:
        return;
    }
  });
  return {
    engagement: spec.name,
    nodes: [...nodes].sort(),
    ...pipeline,
    events,
    foreign,
    ...(cut >= 0 ? { respec: { seq: cut + 1, at: records[cut]!.at, unfollowed: [...started].sort() } } : {}),
  };
}

// ----- as a TLA+ module -----

const str = (v: string): string => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const set = (vs: readonly string[]): string => `{${vs.map(str).join(", ")}}`;
/** A TLA+ function with strings for its domain. An empty one is the empty sequence, which is also a function. */
const fn = (entries: ReadonlyArray<readonly [string, string]>): string => (entries.length ? `(${entries.map(([k, v]) => `${str(k)} :> ${v}`).join(" @@ ")})` : "<<>>");

/**
 * The module `model/check.sh trace` gives to TLC: the pipeline and the events
 * as definitions, on top of `NodeTrace.tla`. `name` is the module's name and
 * must be the file's.
 */
export function traceModule(trace: Trace, name = "TraceRun"): string {
  const events = trace.events.map((e) => {
    const deps = e.deps ? fn(trace.nodes.map((n) => [n, set(e.deps![n] ?? [])] as const)) : "<<>>";
    return `  [k |-> ${str(e.k)}, n |-> ${str(e.k === "graph" ? (trace.nodes[0] ?? "-") : e.n)}, s |-> ${str(e.s)}, x |-> ${str(e.x)}, g |-> ${deps}]`;
  });
  const routes = (s: string) => `[${EXITS.map((x) => `${x} |-> ${str(trace.on[s]![x])}`).join(", ")}]`;
  return [
    `---- MODULE ${name} ----`,
    `\\* Written by \`percheron trace --out <dir>\` from the ledger of ${trace.engagement}: ${trace.events.length} events. Not for editing.`,
    "EXTENDS NodeTrace, TLC",
    `T_Nodes == ${set(trace.nodes)}`,
    `T_Steps == <<${trace.steps.map(str).join(", ")}>>`,
    `T_Kind == ${fn(trace.steps.map((s) => [s, str(trace.kind[s]!)] as const))}`,
    `T_On == ${fn(trace.steps.map((s) => [s, routes(s)] as const))}`,
    `T_Group == ${fn(trace.steps.map((s) => [s, set(trace.group[s]!)] as const))}`,
    `T_Irreversible == ${set(trace.irreversible)}`,
    `T_BaseMoves == ${fn(trace.steps.map((s) => [s, `[recheck |-> ${set(trace.baseMoves[s]!.recheck)}, conflicts |-> ${set(trace.baseMoves[s]!.conflicts)}]`] as const))}`,
    `T_Refusable == ${set(trace.refusable)}`,
    `T_Entry == ${str(trace.entry)}`,
    `T_MaxRounds == ${trace.maxRounds}`,
    `T_MaxHops == ${trace.maxHops}`,
    `T_MaxConcurrent == ${trace.maxConcurrent}`,
    "T_Trace == <<",
    events.join(",\n"),
    ">>",
    "====",
    "",
  ].join("\n");
}

/** The TLC configuration that goes with `traceModule`. `properties` are the invariants of Node.tla to hold the ledger to. */
export function traceConfig(properties: readonly string[]): string {
  const constants = ["Nodes", "Steps", "Kind", "On", "Group", "Irreversible", "BaseMoves", "Refusable", "Entry", "MaxRounds", "MaxHops", "MaxConcurrent", "Trace"];
  return ["SPECIFICATION TSpec", "CONSTANTS", ...constants.map((c) => `    ${c} <- T_${c}`), `INVARIANTS ${properties.join(" ")}`, "CHECK_DEADLOCK TRUE", ""].join("\n");
}
