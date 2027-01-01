/**
 * The work-plan provider: a graph from a plain file.
 *
 * For work no domain tool describes. Someone (a person, or a shaping agent
 * whose output a person ratified) maintains a YAML list of nodes with their
 * dependencies and what each must read; this provider derives the graph from
 * it. The file is the artifact; the graph is recomputed from it on every call.
 *
 *   deriveGraph   <- the file's `nodes`, plus business state from the sidecar
 *   readiness     <- ready unless the node carries `hold:`
 *   nodeContext   <- `defaults.briefs` then the node's `briefs`, and its `facts`
 *   onTransition  -> `<file>.state.json` beside the plan (the only write)
 *
 * Business states are whatever the spec's `transitions` block names. Two are
 * given meaning by the controller on resume, `merged` (the node is done) and
 * `awaiting-merge` (it re-parks at its gate), so a spec that wants a finished
 * node to stay finished across a fresh ledger names its gate-cleared state
 * `merged`.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

import { parse as parseYaml } from "yaml";

import type { Readiness, WorkGraph, WorkNode } from "../contracts/core.js";
import type { NodeContext, NodeTransition, PreflightIssue, Provider, ProviderInfo } from "../contracts/provider.js";

export const WORKPLAN_VERSION = "0.1";

export interface WorkplanConfig {
  /** Path to the plan file, resolved against the working directory. */
  file: string;
}

interface PlanNode {
  key: string;
  title?: string;
  dependsOn: string[];
  /** Files the worker reads first, as the worker's workspace sees them. */
  briefs: string[];
  facts: Record<string, string>;
  branch?: string;
  base?: string;
  /** A reason the node must not start yet. Remove the line to release it. */
  hold?: string;
  /** The larger piece of work the node is part of: what `percheron report` adds up by. */
  group?: string;
}

interface Plan {
  nodes: PlanNode[];
  defaults: { base?: string; branchPrefix?: string; briefs: string[] };
}

interface StateDoc {
  nodes: Record<string, { state: string; refs?: Record<string, string>; cause: string; at: string }>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const strList = (v: unknown): string[] | null => (v === undefined ? [] : Array.isArray(v) && v.every(isStr) ? (v as string[]) : null);

/** Parse and check a plan document. Every problem is reported; nothing is repaired. */
export function parseWorkplan(doc: unknown): { plan?: Plan; problems: string[] } {
  const problems: string[] = [];
  if (!isObj(doc)) return { problems: ["the plan must be a YAML mapping with `workplanVersion` and `nodes`"] };
  if (doc["workplanVersion"] !== WORKPLAN_VERSION) problems.push(`workplanVersion must be "${WORKPLAN_VERSION}" (quoted)`);
  const d = doc["defaults"] === undefined ? {} : doc["defaults"];
  const defaults: Plan["defaults"] = { briefs: [] };
  if (!isObj(d)) problems.push("defaults must be a mapping");
  else {
    for (const k of Object.keys(d)) if (!["base", "branchPrefix", "briefs"].includes(k)) problems.push(`defaults.${k}: unknown key`);
    if (d["base"] !== undefined) isStr(d["base"]) ? (defaults.base = d["base"]) : problems.push("defaults.base must be a branch name");
    if (d["branchPrefix"] !== undefined) isStr(d["branchPrefix"]) ? (defaults.branchPrefix = d["branchPrefix"]) : problems.push("defaults.branchPrefix must be a string");
    const b = strList(d["briefs"]);
    b ? (defaults.briefs = b) : problems.push("defaults.briefs must be a list of paths");
  }
  const nodes: PlanNode[] = [];
  const raw = doc["nodes"];
  if (!Array.isArray(raw) || raw.length === 0) problems.push("nodes must be a non-empty list");
  else {
    raw.forEach((n, i) => {
      const at = `nodes[${i}]`;
      if (!isObj(n)) return void problems.push(`${at} must be a mapping`);
      for (const k of Object.keys(n)) if (!["key", "title", "dependsOn", "briefs", "facts", "branch", "base", "hold", "group"].includes(k)) problems.push(`${at}.${k}: unknown key`);
      if (!isStr(n["key"]) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n["key"])) return void problems.push(`${at}.key must be a slug`);
      const dependsOn = strList(n["dependsOn"]);
      const briefs = strList(n["briefs"]);
      if (!dependsOn) problems.push(`${at}.dependsOn must be a list of node keys`);
      if (!briefs) problems.push(`${at}.briefs must be a list of paths`);
      const facts: Record<string, string> = {};
      if (n["facts"] !== undefined) {
        if (!isObj(n["facts"])) problems.push(`${at}.facts must be a mapping of names to strings`);
        else for (const [k, v] of Object.entries(n["facts"])) typeof v === "string" ? (facts[k] = v) : problems.push(`${at}.facts.${k} must be a string`);
      }
      for (const k of ["title", "branch", "base", "hold", "group"] as const) if (n[k] !== undefined && !isStr(n[k])) problems.push(`${at}.${k} must be a string`);
      nodes.push({
        key: n["key"],
        dependsOn: dependsOn ?? [],
        briefs: briefs ?? [],
        facts,
        ...(isStr(n["title"]) ? { title: n["title"] } : {}),
        ...(isStr(n["branch"]) ? { branch: n["branch"] } : {}),
        ...(isStr(n["base"]) ? { base: n["base"] } : {}),
        ...(isStr(n["hold"]) ? { hold: n["hold"] } : {}),
        ...(isStr(n["group"]) ? { group: n["group"] } : {}),
      });
    });
    const keys = new Set<string>();
    for (const n of nodes) keys.has(n.key) ? problems.push(`node "${n.key}" is listed twice`) : keys.add(n.key);
    for (const n of nodes) for (const dep of n.dependsOn) if (!keys.has(dep)) problems.push(`node "${n.key}" depends on "${dep}", which is not in the plan`);
    // A cycle can never be dispatched; say so now rather than stall later.
    const state = new Map<string, 1 | 2>();
    const byKey = new Map<string, PlanNode>();
    for (const n of nodes) if (!byKey.has(n.key)) byKey.set(n.key, n); // a duplicate is already reported; judge the first
    const visit = (key: string, path: string[]): void => {
      if (state.get(key) === 2) return;
      if (state.get(key) === 1) return void problems.push(`dependency cycle: ${[...path.slice(path.indexOf(key)), key].join(" -> ")}`);
      state.set(key, 1);
      for (const dep of byKey.get(key)?.dependsOn ?? []) if (byKey.has(dep)) visit(dep, [...path, key]);
      state.set(key, 2);
    };
    for (const n of nodes) visit(n.key, []);
  }
  return problems.length ? { problems } : { plan: { nodes, defaults }, problems };
}

export class WorkplanProvider implements Provider<WorkplanConfig> {
  info(): ProviderInfo {
    return { id: "workplan", version: WORKPLAN_VERSION, requires: [] };
  }

  parseConfig(raw: unknown): WorkplanConfig {
    if (!isObj(raw) || !isStr(raw["file"])) throw new Error("workplan config: `file` (path to the plan) is required");
    for (const k of Object.keys(raw)) if (k !== "file") throw new Error(`workplan config: unknown key "${k}"`);
    return { file: isAbsolute(raw["file"]) ? raw["file"] : resolve(raw["file"]) };
  }

  async preflight(config: WorkplanConfig): Promise<PreflightIssue[]> {
    const { problems } = await this.read(config);
    return problems.map((detail) => ({ code: "invalid-plan", detail, blocking: true }));
  }

  async deriveGraph(config: WorkplanConfig): Promise<WorkGraph> {
    const plan = await this.plan(config);
    const state = await this.readState(config);
    const level = levels(plan.nodes);
    const nodes: WorkNode[] = plan.nodes.map((n) => {
      const meta: Record<string, string> = {};
      const branch = n.branch ?? (plan.defaults.branchPrefix !== undefined ? `${plan.defaults.branchPrefix}${n.key}` : undefined);
      const base = n.base ?? plan.defaults.base;
      if (branch) meta["branch"] = branch;
      if (base) meta["base"] = base;
      if (n.hold) meta["held"] = n.hold;
      const s = state.nodes[n.key]?.state;
      if (s) meta["state"] = s;
      return { key: n.key, dependsOn: n.dependsOn, ...(n.title ? { title: n.title } : {}), orderingHint: level.get(n.key) ?? 0, ...(n.group ? { group: n.group } : {}), meta };
    });
    return { nodes, derivedFrom: { id: "workplan", version: WORKPLAN_VERSION } };
  }

  async readiness(config: WorkplanConfig, nodeKey: string): Promise<Readiness> {
    const node = (await this.plan(config)).nodes.find((n) => n.key === nodeKey);
    if (!node) return { ready: false, blockedBy: ["not-in-plan"] };
    return node.hold ? { ready: false, blockedBy: ["held"] } : { ready: true, blockedBy: [] };
  }

  async nodeContext(config: WorkplanConfig, node: WorkNode): Promise<NodeContext> {
    const plan = await this.plan(config);
    const n = plan.nodes.find((p) => p.key === node.key);
    const facts: Record<string, string> = { ...(n?.facts ?? {}) };
    if (node.meta["branch"]) facts["branch"] = node.meta["branch"];
    if (node.meta["base"]) facts["base"] = node.meta["base"];
    return {
      key: node.key,
      ...(node.title ? { title: node.title } : {}),
      briefRefs: [...plan.defaults.briefs, ...(n?.briefs ?? [])],
      facts,
    };
  }

  async onTransition(config: WorkplanConfig, nodeKey: string, transition: NodeTransition): Promise<void> {
    const state = await this.readState(config);
    state.nodes[nodeKey] = {
      state: transition.to,
      ...(transition.refs && Object.keys(transition.refs).length ? { refs: transition.refs } : {}),
      cause: transition.cause,
      at: new Date().toISOString(),
    };
    const path = statePath(config);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(`${path}.tmp`, JSON.stringify(state, null, 2));
    await rename(`${path}.tmp`, path);
  }

  /** The sidecar this provider rewrites as nodes change state. */
  statePaths(config: WorkplanConfig): string[] {
    return [statePath(config)];
  }

  private async read(config: WorkplanConfig): Promise<{ plan?: Plan; problems: string[] }> {
    let text: string;
    try {
      text = await readFile(config.file, "utf8");
    } catch {
      return { problems: [`cannot read the plan at ${config.file}`] };
    }
    try {
      return parseWorkplan(parseYaml(text));
    } catch (err) {
      return { problems: [`the plan is not valid YAML: ${(err as Error).message}`] };
    }
  }

  private async plan(config: WorkplanConfig): Promise<Plan> {
    const { plan, problems } = await this.read(config);
    if (!plan) throw new Error(`workplan: ${problems.join("; ")}`);
    return plan;
  }

  private async readState(config: WorkplanConfig): Promise<StateDoc> {
    try {
      const doc = JSON.parse(await readFile(statePath(config), "utf8")) as StateDoc;
      return isObj(doc.nodes) ? doc : { nodes: {} };
    } catch {
      return { nodes: {} };
    }
  }
}

const statePath = (config: WorkplanConfig): string => `${config.file}.state.json`;

/** Longest dependency chain below each node: an ordering hint, nothing more. */
function levels(nodes: PlanNode[]): Map<string, number> {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const out = new Map<string, number>();
  const level = (key: string): number => {
    const known = out.get(key);
    if (known !== undefined) return known;
    out.set(key, 0); // a cycle was refused at preflight; this only stops runaway recursion
    const l = Math.max(-1, ...(byKey.get(key)?.dependsOn ?? []).map(level)) + 1;
    out.set(key, l);
    return l;
  };
  for (const n of nodes) level(n.key);
  return out;
}
