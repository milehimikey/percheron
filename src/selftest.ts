/**
 * The pipeline self-test: a trivial node sent through every step kind an
 * engagement's spec uses, with that spec's own adapters, roles, models and
 * concurrency, before real work is dispatched in a new environment.
 *
 * Why it exists: the first real run on a new machine found its faults one
 * round of real work at a time (a read-only reviewer that could not write its
 * findings, a cache shared by sandboxes that ran at once). A smoke test that
 * covered an agent step and a check had passed. This runs every step kind,
 * and as many nodes at once as the spec allows.
 *
 * What it keeps from the spec: step ids, kinds, routes, parallel groups, roles,
 * adapters, `maxConcurrent`. What it replaces: the work (each agent step gets
 * a contract that does one trivial thing), the checks (each becomes a probe
 * that the command's program exists, never the command itself: a check may
 * apply a plan), and the human gates (each passes straight through and is
 * reported as not exercised: only an outside fact or a person clears one).
 */

import { fileURLToPath } from "node:url";

import type { WorkGraph, WorkNode } from "./contracts/core.js";
import type { LedgerEventRecord, NodePipelineState } from "./contracts/ledger.js";
import type { NodeContext, Provider } from "./contracts/provider.js";
import type { EngagementSpec, StepSpec } from "./controller/spec.js";

const shipped = (name: string) => fileURLToPath(new URL(`../roles/${name}`, import.meta.url));

export interface SelftestPlan {
  spec: EngagementSpec;
  provider: Provider<unknown>;
  /** What the self-test does not exercise, and why. */
  skipped: Array<{ step: string; why: string }>;
  /** The branches its nodes work on. A pushing adapter leaves them on the remote. */
  branches: string[];
}

/** The step's routes with every failure sent to a person: a self-test reports a fault, it does not work round it. */
function stopOnFailure<T extends string>(on: Partial<Record<string, T>>): Partial<Record<"done" | "handoff" | "blocked" | "failed", T | "escalate">> {
  return {
    ...(on["done"] ? { done: on["done"] } : {}),
    ...(on["handoff"] ? { handoff: on["handoff"] } : {}),
    blocked: "escalate",
    failed: "escalate",
  };
}

/** The program a check command runs, past any `env VAR=value` in front of it. */
export function programOf(argv: string[]): string | undefined {
  let i = 0;
  if (argv[i] === "env") {
    i += 1;
    while (i < argv.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i]!) || argv[i]!.startsWith("-"))) i += 1;
  }
  return argv[i];
}

export function selftestPlan(spec: EngagementSpec, opts: { stamp: string; base: string; nodes?: number }): SelftestPlan {
  const skipped: SelftestPlan["skipped"] = [];
  const name = `${spec.name}-selftest-${opts.stamp}`;

  const steps: StepSpec[] = spec.pipeline.steps.map((step): StepSpec => {
    switch (step.kind) {
      case "agent":
        // A failure here is a fault in the pipeline, not work to send back: it stops and is reported.
        return { ...step, contractRef: shipped(step.readOnly ? "selftest-reader.md" : "selftest-writer.md"), on: stopOnFailure(step.on) };
      case "judge":
        return { ...step, contractRef: shipped("selftest-reader.md"), rubrics: ["selftest"], rubricRefs: [] };
      case "check": {
        const programs = [...new Set(step.run.map(programOf).filter((p): p is string => !!p))];
        skipped.push({ step: step.id, why: `its commands are not run; only that their programs exist (${programs.join(", ") || "none"})` });
        return {
          id: step.id,
          kind: "check",
          // The program's name is an argument, never part of the script, so a spec cannot smuggle a command in through it.
          run: programs.map((p) => ["sh", "-c", 'command -v "$1" >/dev/null 2>&1 || { echo "FAILED $1 is not installed or not executable in this environment"; exit 1; }', "probe", p]),
          on: { ...(step.on["done"] ? { done: step.on["done"] } : {}), failed: "escalate" },
        };
      }
      case "human":
        skipped.push({ step: step.id, why: `a gate (${step.acceptance.observer}) is cleared by a person or an outside fact; the self-test passes straight through it` });
        return { id: step.id, kind: "check", run: [["true"]], on: { done: step.on["done"] ?? "node-done", failed: "escalate" } };
    }
  });

  const count = Math.max(1, opts.nodes ?? spec.scheduling?.maxConcurrent ?? 1);
  const nodes: WorkNode[] = Array.from({ length: count }, (_, i) => {
    const key = `selftest-${i + 1}`;
    return { key, dependsOn: [], title: `percheron self-test ${opts.stamp} ${i + 1}`, meta: { branch: `selftest/${opts.stamp}/${key}`, base: opts.base } };
  });
  const graph: WorkGraph = { nodes, derivedFrom: { id: "selftest", version: "1" } };
  const provider: Provider<unknown> = {
    info: () => ({ id: "selftest", version: "1", requires: [] }),
    parseConfig: (raw) => raw,
    preflight: async () => [],
    deriveGraph: async () => graph,
    readiness: async () => ({ ready: true, blockedBy: [] }),
    nodeContext: async (_config, node): Promise<NodeContext> => ({
      key: node.key,
      ...(node.title ? { title: node.title } : {}),
      briefRefs: [],
      facts: { file: `selftest-${opts.stamp}-${node.key}.md`, branch: node.meta["branch"]!, base: opts.base },
    }),
    onTransition: async () => {},
  };

  const selftest: EngagementSpec = {
    name,
    ...(spec.engagement?.mode ? { engagement: { mode: spec.engagement.mode } } : {}),
    work: { provider: "selftest", config: {} },
    roles: spec.roles,
    ...(spec.adapters ? { adapters: spec.adapters } : {}),
    ...(spec.ledger ? { ledger: spec.ledger } : {}),
    scheduling: { maxConcurrent: spec.scheduling?.maxConcurrent ?? count },
    // Nothing here is worth much: a task that needs more than this is not doing the trivial thing it was asked.
    budgets: { perNodeUsd: 3, perTask: { usd: 0.5, maxTurns: 20, timeoutMs: 600_000 } },
    // Precedent and earlier engagements are for real work.
    decisions: { fromGraph: "off" },
    pipeline: { entry: spec.pipeline.entry, guards: { maxRounds: 1, maxHops: steps.length * 3 + 2 }, steps },
  };
  return { spec: selftest, provider, skipped, branches: nodes.map((n) => n.meta["branch"]!) };
}

export interface StepResult {
  step: string;
  kind: string;
  role?: string;
  /** How many of the nodes got through this step, and the first thing that went wrong for one that did not. */
  passed: number;
  failed: number;
  notReached: number;
  problem?: string;
}

/** One line per step: how many nodes got through it, read from the ledger. */
export function selftestReport(spec: EngagementSpec, nodes: NodePipelineState[], events: LedgerEventRecord[]): StepResult[] {
  const total = nodes.length;
  return spec.pipeline.steps.map((step) => {
    const role = "role" in step ? step.role : undefined;
    let passed = 0;
    let failed = 0;
    let problem: string | undefined;
    for (const node of nodes) {
      const mine = events.map((e) => e.event).filter((e) => "nodeKey" in e && e.nodeKey === node.nodeKey && "stepId" in e && e.stepId === step.id);
      const ends = mine.filter((e) => e.kind === "exited" || e.kind === "check" || e.kind === "judged");
      if (ends.length === 0) continue;
      const bad = ends.find((e) => (e.kind === "exited" && e.exit !== "done") || (e.kind === "check" && !e.pass) || (e.kind === "judged" && !e.verdict));
      if (!bad) {
        passed += 1;
        continue;
      }
      failed += 1;
      problem ??=
        bad.kind === "exited"
          ? `${node.nodeKey}: exited ${bad.reported ?? bad.exit}${bad.violations?.length ? ` (${bad.violations.join("; ")})` : ""}${bad.summary ? `: ${bad.summary}` : ""}`
          : `${node.nodeKey}: ${"detail" in bad ? bad.detail : ""}`;
    }
    return { step: step.id, kind: step.kind, ...(role ? { role } : {}), passed, failed, notReached: total - passed - failed, ...(problem ? { problem } : {}) };
  });
}
