/**
 * The percheron controller — a small deterministic engine, no model calls.
 *
 * Responsibilities (and nothing else):
 *   derive the graph from the provider · dispatch agent steps through
 *   adapters · run check steps via adapter-located exec and judge them ·
 *   route on the closed exit enum · enforce guards and budgets honestly ·
 *   park at human gates and wake on observed facts · keep both ledgers true.
 *
 * All judgment lives elsewhere: in the gates (checks), the agents (review),
 * and the human (merge). The controller is the state machine — on purpose
 * (Khourshid's critique, accepted as the design).
 *
 * Budget policy (v0.2, from the toolshed benchmark): the node budget is
 * checked AT DISPATCH and the remaining headroom travels with the task as an
 * adapter-enforced ceiling. A task that exits `done` is never escalated for
 * spend after the fact — the post-exit guard once killed a successful run.
 *
 * Limitations, explicit:
 *   - judge steps score a rubric through a read-only agent task and record the
 *     typed verdict as evidence; advisory: `on.done` is always the route.
 *   - dispatch policy: a node dispatches when every dependsOn node is
 *     terminal-done, readiness.ready is true, and no provider hold
 *     (meta.held) is present — the conservative reading; em itself treats
 *     in-engagement upstreams as ordering only.
 */

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import type { Adapter, ExecResult, TaskRequest, TaskRef, TaskStatus, WorkspaceRef } from "../contracts/adapter.js";
import type { AbandonReason } from "../contracts/ledger.js";
import { checkGuarantees } from "./guarantees.js";
import type { Artifact, ExitKind, Ref } from "../contracts/core.js";
import type { DecisionRecord, InputManifest, Precedent, Ruling, RulingOutcome } from "../contracts/decision.js";
import {
  admit,
  classRates,
  acknowledgedVersions,
  changedInputs,
  foldDecisions,
  foldPrecedents,
  foldUpstream,
  importedFor,
  mergePrecedents,
  renderChanged,
  upstreamBlockers,
  upstreamOf,
  versionOf,
  type Imported,
  manifestOf,
  renderPrecedents,
  type ClassRate,
  normalizeDecisions,
  parseDecisionArtifact,
  renderInForce,
  reviewOrder,
  staleNodes,
  visibleTo,
  type DecisionIndex,
  type DecisionState,
} from "./decisions.js";
import { parseFindings } from "./findings.js";
import { pinBasis } from "./basis.js";
import type {
  AcceptanceObserver,
  AcceptanceSpec,
  Ledger,
  LedgerEvent,
  LedgerEventRecord,
  NodePipelineState,
  PrecedentSource,
  UpstreamSource,
  JudgeVerdict,
} from "../contracts/ledger.js";
import type { NodeContext, Provider } from "../contracts/provider.js";
import type { WorkGraph, WorkNode } from "../contracts/core.js";
import type {
  AgentStepSpec,
  CheckStepSpec,
  EngagementSpec,
  HumanStepSpec,
  RouteTarget,
  StepSpec,
  JudgeStepSpec,
} from "./spec.js";
import { isBuiltInGate } from "./spec.js";
import { SYMBOL_LANGUAGES, changedLines, kotlinDeclarations, touchedDeclarations } from "../symbols.js";
import type { Notice, NoticeKind, Notifier } from "./notify.js";
import { buildCase, serializeCase } from "./cases.js";

/** The node ref that keeps which facts a gate has already sent the node back on, one source id to a line. */
const GATE_FACTS_ACTED = "gateFactsActed";
/**
 * How many of them a node keeps: more than any node is sent back on in its life. None is let go, since a
 * fact forgotten would send the node back again. A gate's observer is told how much room is left and acts
 * on no more new facts than that; with none left the forge no longer refuses the node, and a person does.
 */
const GATE_FACTS_KEPT = 200;
/** The acceptance a person gives by name with `percheron accept`; see `HumanStepSpec`. */
const SIGN_OFF = "sign-off";
/** The acceptance the ledger gives: every decision the node made has a ruling. */
const DECISIONS_RULED = "decisions-ruled";

/** Opens the rerun feedback for a change in an earlier engagement; also how an older note of that kind is found and replaced. */
const UPSTREAM_CHANGED = "Decisions this work was handed from an earlier engagement have changed:";

/** The shipped contract fragment every step that declares a `decision` artifact is given. */
const DECISIONS_CONTRACT = fileURLToPath(new URL("../../roles/decisions.md", import.meta.url));

/** One ruling as a person gives it. */
export interface RulingInput {
  outcome: RulingOutcome;
  /** An existing option id. Overrule only. */
  replacementChoice?: string;
  /** The person's own option, when none of the agent's was right. Overrule only. */
  replacementText?: string;
  reason?: string;
  effect?: Ruling["effect"];
  by?: string;
  via?: Ruling["via"];
}

export interface ControllerDeps {
  provider: Provider<unknown>;
  adapters: Record<string, Adapter>;
  observers: Record<string, AcceptanceObserver>;
  ledger: Ledger;
  /** Earlier engagements this one builds on; read at the start of every tick. */
  upstream?: UpstreamSource[];
  /** Standing rules ratified in other engagements, read from the graph at the start of every tick. Advice only. */
  precedents?: PrecedentSource;
  /**
   * Share the engagement with other controllers: before acting on a node,
   * claim it on the ledger. Needs a ledger whose conditional append is
   * atomic across processes. `id` names this controller (default: random);
   * `ttlMs` is how long a claim lasts unrenewed (default 60 s).
   */
  claims?: { id?: string; ttlMs?: number };
  /**
   * Tell a person when a node stops for them. `on` narrows which stops are
   * told (default: all). `evidenceRoot` is the directory that holds one
   * evidence directory per node, named in the notice when given.
   */
  notify?: { notifier: Notifier; on?: readonly NoticeKind[]; evidenceRoot?: string };
  /**
   * File a case at every dispatch: what the agent was given and where the
   * workspace stood. See `cases.ts`. The CLI switches it on; a host that
   * builds a Controller itself opts in.
   */
  cases?: boolean;
  /** Progress lines for a human tail; default console.error. */
  log?: (line: string) => void;
}

/**
 * Loop feedback must name the failure, not the noise around it (scale
 * benchmark: a 900s gradle run ended in 30 lines of Axon shutdown INFO logs
 * and "6 failed" — the retry learned nothing). Keep the lines that carry
 * failure signatures (test names, assertion text, compiler errors, failed
 * tasks), then the tail for the summary.
 */
export function failureExcerpt(output: string, opts: { maxSignal?: number; tail?: number } = {}): string {
  const maxSignal = opts.maxSignal ?? 60;
  const tailN = opts.tail ?? 12;
  const lines = output.split("\n").map((l) => l.trimEnd()).filter((l) => l.length > 0);
  const signal = /FAILED|FAIL\b|\berror\b|Error|Exception|expected|but was|but got|AssertionError|assert|\be: |Task .* FAILED|tests completed|failing|not found|Unresolved|cannot|BUILD FAILED/;
  // Framework log lines (any level below ERROR) are noise even when they say
  // "Exception": a gRPC WARN storm buried the one real AssertionError.
  const noise = /^\S+\s+(INFO|DEBUG|TRACE|WARN)\s|^\d{4}-\d{2}-\d{2}T[^ ]+\s+(INFO|DEBUG|TRACE|WARN)\b|^\s+at [\w.$]+\(|^io\.grpc\.|\[grpc-/;
  const picked = lines.filter((l) => signal.test(l) && !noise.test(l)).slice(0, maxSignal);
  const tail = lines.filter((l) => !noise.test(l)).slice(-tailN);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of [...picked, ...tail]) {
    if (seen.has(l)) continue;
    seen.add(l);
    out.push(l);
  }
  return out.join("\n");
}

/**
 * Directories of JUnit XML a failing check named: gradle's
 * `build/test-results/<task>` directly, or derived from the HTML report path
 * it prints ("See the report at: file:///…/build/reports/tests/test/index.html").
 * Under `gradle --quiet` the per-test FAILED lines are suppressed and only
 * "N tests completed, 1 failed" survives (scale benchmark finding 11); the
 * XML still names the test. A bare "tests completed, N failed" with no path
 * falls back to the default `build/test-results`.
 */
export function testResultDirs(output: string): string[] {
  const dirs = new Set<string>();
  const strip = (s: string) => s.replace(/^file:\/\//, "");
  for (const m of output.matchAll(/((?:file:\/\/)?[\w@~./-]*build\/test-results(?:\/[\w.-]+)?)/g)) dirs.add(strip(m[1]!));
  for (const m of output.matchAll(/((?:file:\/\/)?[\w@~./-]*)build\/reports\/tests\/([\w.-]+)\/index\.html/g)) {
    dirs.add(`${strip(m[1]!)}build/test-results/${m[2]}`);
  }
  if (dirs.size === 0 && /\d+ tests? completed, \d+ failed/.test(output)) dirs.add("build/test-results");
  return [...dirs];
}

/**
 * ktlint names its report files, not its findings: "Please see the following
 * reports:\n - <path>/ktlintMainSourceSetCheck.txt". These are the paths.
 */
export function ktlintReportFiles(output: string): string[] {
  const files = new Set<string>();
  for (const m of output.matchAll(/((?:file:\/\/)?[\w@~./-]*build\/reports\/ktlint\/[\w.-]+\/[\w.-]+\.txt)/g)) {
    files.add(m[1]!.replace(/^file:\/\//, ""));
  }
  return [...files];
}

/** One `KTLINT <file>:<line>:<col>: <rule message>` per finding, ANSI colour stripped. */
export function ktlintReportLines(text: string): string[] {
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  const lines: string[] = [];
  for (const raw of plain.split("\n")) {
    const line = raw.trim();
    if (/^\S+\.kts?:\d+:\d+:\s/.test(line)) lines.push(`KTLINT ${line}`);
  }
  return lines;
}

/**
 * True when the check failed only on tests the node did not touch: every
 * `FAILED <class>.<test>` line names a class whose package directory and
 * whose simple name are both absent from the changed-file list. Empty
 * inputs are never "unrelated": no named test, or no diff, means the
 * failure is the node's until proven otherwise.
 */
export function failuresUnrelatedToDiff(junitLines: string[], changedFiles: string[]): boolean {
  if (junitLines.length === 0 || changedFiles.length === 0) return false;
  const changed = changedFiles.map((f) => f.replace(/\\/g, "/"));
  for (const line of junitLines) {
    const m = /^FAILED\s+([\w$.]+)\.[^.\s]/.exec(line);
    if (!m) return false;
    const cls = m[1]!.split("$")[0]!;
    const parts = cls.split(".");
    const simple = parts.pop()!;
    const pkgDir = parts.join("/");
    const related = changed.some(
      (f) => f.includes(`/${simple}.`) || f.startsWith(`${simple}.`) || (pkgDir !== "" && f.includes(`${pkgDir}/`)),
    );
    if (related) return false;
  }
  return true;
}

/** The workspace as the no-progress guard sees it at one loop-back. */
interface WorkState {
  hash: string;
  commit: string;
  uncommitted: string[];
  exec: (command: string[]) => Promise<ExecResult>;
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * What a check's failure looks like with the parts that differ between two
 * runs of the same failure taken out: how long it took, and where its full
 * output was filed. Everything else is kept, numbers too, so a failure that
 * moved (another line, another value) is a different failure.
 */
export function failureSignature(failure: string): string {
  return failure
    .split("\n")
    .filter((l) => !/^full output: /.test(l.trim()))
    .join("\n")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|m|min|mins|minutes|h)\b/g, "<t>")
    .replace(/\s+/g, " ")
    .replace(/<t>(?: <t>)+/g, "<t>")
    .trim();
}

/**
 * The files and test classes a check's failure names: anything written as a
 * path, anything with a source-file ending, and the class of each failing
 * test (written `class:<package path>/<Class>`, since a class is matched more
 * loosely than a file). Empty when the failure names nothing a change could be
 * held against.
 */
export function failureNames(failure: string): string[] {
  const names = new Set<string>();
  for (const line of failure.split("\n")) {
    if (/^full output: /.test(line.trim())) continue;
    const test = /^FAILED\s+([\w$.]+)\.[^.\s]/.exec(line.trim());
    if (test) names.add(`class:${test[1]!.split("$")[0]!.replace(/\./g, "/")}`);
    for (const m of line.replace(/\b\w+:\/\/\S+/g, " ").matchAll(/[\w@+.-]*(?:\/[\w@+.-]+)+|\b[\w@+-]+(?:\.[\w@+-]+)*\.(?:kts?|java|scala|groovy|gradle|tsx?|jsx?|mjs|cjs|json|ya?ml|toml|xml|properties|md|txt|py|go|rs|rb|sql|sh|tf|em|html|css)\b/g)) {
      const name = m[0].replace(/^\.?\//, "").replace(/[.:]+$/, "");
      // A bare command (`./gradlew`) is not something the work is about.
      if (name && /[A-Za-z]/.test(name) && (name.includes("/") || name.includes("."))) names.add(name);
    }
  }
  return [...names];
}

/**
 * True when a change touches something a failure names. For a named file: that
 * file, or a file of the same name anywhere. For a failing test's class: also
 * any file in its package, since the test and the code it tests live side by
 * side. A file merely in the same directory as a named file is not a touch: an
 * agent that keeps rewriting its own note beside the file a check wants has
 * not answered the check (cloud machine, 2026-11-21).
 */
export function changeTouchesFailure(names: string[], changedFiles: string[]): boolean {
  const stem = (f: string) => f.split("/").pop()!.replace(/\.[^.]+$/, "");
  const dir = (f: string) => f.split("/").slice(0, -1).join("/");
  const changed = changedFiles.map((f) => f.replace(/\\/g, "/"));
  return names.some((named) => changed.some((f) => {
    const isClass = named.startsWith("class:");
    const n = isClass ? named.slice(6) : named;
    if (f === n || f.endsWith(`/${n}`) || n.endsWith(`/${f}`)) return true;
    if (stem(f) === stem(n)) return true;
    if (!isClass) return false;
    const d = dir(n);
    return d !== "" && (dir(f) === d || dir(f).endsWith(`/${d}`) || d.endsWith(`/${dir(f)}`) && dir(f) !== "");
  }));
}

/**
 * The judge's `verdict` artifact as a typed JudgeVerdict: the first JSON object
 * in the text (bare or inside a ```json fence) with a `rubric` string and a
 * `criteria` list whose entries carry an `id` and a numeric `score` in [0, 1].
 * Anything else is null: no verdict, which the controller records as such.
 */
export function parseJudgeVerdict(text: string): JudgeVerdict | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidates = [fenced?.[1], text, text.slice(text.indexOf("{"))].filter((c): c is string => typeof c === "string");
  for (const c of candidates) {
    let obj: unknown;
    try {
      obj = JSON.parse(c.trim());
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const o = obj as Record<string, unknown>;
    if (typeof o["rubric"] !== "string" || !Array.isArray(o["criteria"])) continue;
    const criteria: JudgeVerdict["criteria"] = [];
    let ok = true;
    for (const raw of o["criteria"] as unknown[]) {
      const r = raw as Record<string, unknown>;
      const score = typeof r?.["score"] === "number" ? r["score"] : typeof r?.["score"] === "boolean" ? (r["score"] ? 1 : 0) : NaN;
      if (typeof r?.["id"] !== "string" || !Number.isFinite(score) || score < 0 || score > 1) { ok = false; break; }
      criteria.push({
        id: r["id"],
        score,
        ...(typeof r["evidence"] === "string" ? { evidence: r["evidence"] } : {}),
        ...(typeof r["note"] === "string" ? { note: r["note"] } : {}),
      });
    }
    if (!ok) continue;
    return { rubric: o["rubric"], criteria, ...(typeof o["summary"] === "string" ? { summary: o["summary"] } : {}) };
  }
  return null;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

/** One `FAILED <class>.<test>: <message>` line per failing/erroring JUnit testcase. */
export function junitFailureLines(xml: string): string[] {
  const out: string[] = [];
  const attr = (s: string, k: string): string => {
    const m = new RegExp(`\\b${k}="([^"]*)"`).exec(s);
    return m ? unescapeXml(m[1]!) : "";
  };
  for (const tc of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const f = /<(failure|error)\b([^>]*)/.exec(tc[2] ?? "");
    if (!f) continue;
    const cls = attr(tc[1]!, "classname");
    const name = attr(tc[1]!, "name");
    const msg = attr(f[2]!, "message").split("\n")[0]?.trim() ?? "";
    out.push(`FAILED ${cls ? `${cls}.` : ""}${name}${msg ? `: ${msg}` : ""}`.slice(0, 300));
  }
  return out;
}

/** How many measures one check step may record. A command that prints more is reporting, not measuring. */
const MAX_MEASURES = 24;

/**
 * The numbers a check command reported about the work: each line of its
 * standard output that reads `MEASURE <name> <number>`, the name a slug.
 * A check's verdict is its exit code and nothing else; a measure is a number
 * kept beside the verdict, for counting (`percheron report`). Nothing routes
 * on one. A line that is nearly a measure (no number, a name that is not a
 * slug) is not one, and is left as output.
 */
export function measuresIn(stdout: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of stdout.split("\n")) {
    const m = /^MEASURE\s+([a-z][a-z0-9._-]*)\s+(-?\d+(?:\.\d+)?)\s*$/.exec(line);
    if (!m) continue;
    if (!(m[1]! in out) && Object.keys(out).length >= MAX_MEASURES) continue;
    out[m[1]!] = Number(m[2]);
  }
  return out;
}

interface CheckOutcome {
  pass: boolean;
  details: string[];
  lastFailure?: string;
  /** The pinned base the commands were given, when one asked for it. The check runs off the tick, so it is stored when the result is collected. */
  baseRevision?: string;
  /** Set when a command exited with one of the step's `escalateOn` codes: why the node escalates instead of taking `on.failed`. */
  escalate?: string;
  /** Commands that failed on tests outside the node's diff and passed when run again unchanged. */
  flakes?: Array<{ command: string; tests: string[]; evidence?: string }>;
  /** What the commands reported with `MEASURE` lines, the last value of each name. */
  measures?: Record<string, number>;
}

export interface SettleSummary {
  done: string[];
  escalated: string[];
  parked: string[];
  pending: string[];
}

/** How long an abandoned task whose status cannot be read is still polled before it is given up on. */
const ABANDONED_UNREADABLE_MS = 24 * 3_600_000;

export class Controller {
  private readonly spec: EngagementSpec;
  private readonly deps: ControllerDeps;
  private readonly steps: Map<string, StepSpec>;
  private readonly stepOrder: string[];
  private providerConfig!: unknown;
  private graph!: WorkGraph;
  private readonly log: (line: string) => void;
  /** The earlier engagements as last read. */
  private upstream: Imported[] = [];
  /** Standing rules from other engagements, as the graph last gave them, for this engagement's classes. */
  private wide: Precedent[] = [];
  /** Whether the last read of them failed, so the reason is logged once and not every tick. */
  private wideFailed = false;
  /** Why each waiting node was last said to be waiting, so the reason is logged once. */
  private readonly waitingOn = new Map<string, string>();
  /** This controller's name on its claims, and when each of its claims lapses. */
  private readonly claimId: string;
  private readonly claimTtlMs: number;
  private readonly held = new Map<string, number>();
  private readonly yielded = new Map<string, string>();
  /** Whether this controller has written down the graph and settings it runs with. */
  private planRecorded = false;
  /** Why no new node is being started (`scheduling.holdWhen`), as last worked out; null when nothing holds the wave. */
  private waveHold: string | null = null;
  /** Nodes whose base could not be brought in at their gate, and why, so it is said once. */
  private readonly baseTrouble = new Map<string, string>();

  constructor(spec: EngagementSpec, deps: ControllerDeps) {
    this.spec = spec;
    this.deps = deps;
    this.steps = new Map(spec.pipeline.steps.map((s) => [s.id, s]));
    this.stepOrder = spec.pipeline.steps.map((s) => s.id);
    this.log = deps.log ?? ((l) => console.error(`[percheron] ${l}`));
    this.claimId = deps.claims?.id ?? `controller-${Math.random().toString(36).slice(2, 10)}`;
    this.claimTtlMs = deps.claims?.ttlMs ?? 60_000;
    if (!this.steps.has(spec.pipeline.entry)) {
      throw new Error(`spec: entry step "${spec.pipeline.entry}" not defined`);
    }
    // Validate parallel groups: symmetric membership, agent-kind, identical routes.
    for (const s of spec.pipeline.steps) {
      if (s.kind !== "agent" || !s.parallelWith?.length) continue;
      for (const other of s.parallelWith) {
        const o = this.steps.get(other);
        if (!o || o.kind !== "agent") {
          throw new Error(`spec: ${s.id} parallelWith "${other}" is not an agent step`);
        }
        if (!(o.parallelWith ?? []).includes(s.id)) {
          throw new Error(`spec: parallel group asymmetric: ${other} must list ${s.id}`);
        }
        if (JSON.stringify(o.on) !== JSON.stringify(s.on)) {
          throw new Error(`spec: parallel group ${s.id}/${other} must share an identical "on" map`);
        }
      }
    }
    // Guarantees, against the adapters as built: the authoritative check (the
    // loader's ran on static declarations). Refused here means nothing was
    // dispatched. A role whose adapter is not registered fails at its first
    // dispatch, as before.
    const issues = checkGuarantees(spec, (id) => deps.adapters[id]?.info().guarantees ?? null);
    for (const w of issues.filter((i) => i.severity === "warning")) this.log(`guarantee warning ${w.path}: ${w.message}`);
    const errors = issues.filter((i) => i.severity === "error");
    if (errors.length) {
      throw new Error(
        `spec: refused before any dispatch, ${errors.length} guarantee(s) the bound adapters do not keep:\n` +
          errors.map((e) => `  ${e.path}: ${e.message}\n    fix: ${e.fix}`).join("\n"),
      );
    }
  }

  /** All member steps of the group containing stepId (sorted by declaration order). */
  private group(stepId: string): AgentStepSpec[] {
    const step = this.steps.get(stepId);
    if (!step || step.kind !== "agent" || !step.parallelWith?.length) return [];
    const ids = new Set([step.id, ...step.parallelWith]);
    return this.spec.pipeline.steps.filter(
      (s): s is AgentStepSpec => s.kind === "agent" && ids.has(s.id),
    );
  }

  /** Preflight + derive. Throws on any blocking preflight issue. */
  async plan(): Promise<WorkGraph> {
    this.providerConfig = this.deps.provider.parseConfig(this.spec.work.config);
    const issues = await this.deps.provider.preflight(this.providerConfig);
    for (const i of issues) {
      this.log(`preflight ${i.blocking ? "BLOCKING" : "advisory"} [${i.code}] ${i.detail}`);
    }
    const blocking = issues.filter((i) => i.blocking);
    if (blocking.length > 0) {
      throw new Error(
        `preflight: ${blocking.length} blocking issue(s) — fan-out refused: ${blocking
          .map((i) => i.code)
          .join(", ")}`,
      );
    }
    this.graph = await this.deps.provider.deriveGraph(this.providerConfig);
    this.log(`graph: ${this.graph.nodes.length} node(s) from ${this.graph.derivedFrom.id} ${this.graph.derivedFrom.version}`);
    return this.graph;
  }

  /**
   * One pass over every node: dispatch, poll, judge, route, park, wake.
   * Returns true when anything changed (progress was made).
   */
  async tick(): Promise<boolean> {
    if (!this.graph) await this.plan();
    if (!this.planRecorded) {
      this.planRecorded = true;
      await this.recordPlan();
    }
    let progressed = false;
    const states = await this.nodeStates();
    await this.readWaveHold(states);
    await this.readWide();
    if (this.deps.upstream?.length) {
      await this.readUpstream();
      if (await this.sendBackForUpstream(states)) progressed = true;
    }

    for (const node of this.graph.nodes) {
      let state = states.get(node.key) ?? this.freshState(node.key);
      if (state.terminal) {
        // Shared engagements: an abandoned task on a finished node is left to
        // whichever single controller next owns it; its result is ignored either way.
        if (state.abandoned?.length && !this.deps.claims) {
          const before = JSON.stringify(state.abandoned);
          const collected = await this.collectAbandoned(state);
          // Also kept when nothing was collected but an entry began failing: its clock must outlive the tick.
          if (collected || JSON.stringify(state.abandoned) !== before) {
            await this.deps.ledger.setNodeState(state);
            states.set(node.key, state);
          }
          if (collected) progressed = true;
        }
        continue;
      }
      if (this.deps.claims) {
        // Claim only a node there is something to do on: a gate that would clear, a node that would start, a step in progress.
        if (state.parked && !(await this.gateReady(node, state)) && !this.baseDue(state, states)) continue;
        if (state.stepId === null && !["merged", "gap", "awaiting-merge"].includes(String(node.meta["state"])) && !(await this.dispatchable(node, states))) continue;
        const claim = await this.claim(node.key);
        if (!claim.ok) continue;
        // A fresh claim comes with the node as the ledger has it now: the tick's copy may predate another controller's last write.
        if (claim.state !== undefined) {
          state = claim.state ?? this.freshState(node.key);
          states.set(node.key, state);
          if (state.terminal) continue;
        }
      }
      const before = JSON.stringify(state);
      // A node a person put back at a step takes a place like one that starts: it waits when the places are taken.
      if (state.waiting) {
        if (this.activeNodes(states) >= (this.spec.scheduling?.maxConcurrent ?? 4)) continue;
        delete state.waiting;
      }
      if (state.abandoned?.length) await this.collectAbandoned(state);
      await this.advance(node, state, states);
      if (JSON.stringify(state) !== before) {
        await this.deps.ledger.setNodeState(state);
        states.set(node.key, state);
        progressed = true;
        // A node that just stopped may be the one that makes it a pattern: the nodes after it in this tick must not start into it.
        if (this.spec.scheduling?.holdWhen) await this.readWaveHold(states);
      }
    }
    return progressed;
  }

  /**
   * Tick until quiescent: every node terminal, or only parked/held nodes
   * remain and a full tick makes no progress. Parked nodes wake on later
   * runs — the controller is resumable by design, so returning while gates
   * wait is the normal exit, not a failure.
   *
   * The exception is a gate the forge can refuse (`acceptance.failedOn`):
   * while a node is parked at one, the run keeps polling, because a check
   * that fails has to send the node back with nobody there to run this again.
   * It ends when those nodes are done or stopped, at `maxTicks`, or on
   * `percheron stop`.
   */
  async runUntilSettled(opts?: {
    pollMs?: number;
    maxTicks?: number;
  }): Promise<SettleSummary> {
    const pollMs = opts?.pollMs ?? 2000;
    const maxTicks = opts?.maxTicks ?? 1000;
    let toldWaiting = "";
    try {
      for (let i = 0; i < maxTicks; i++) {
        const progressed = await this.tick();
        const summary = await this.summary();
        if (summary.pending.length === 0 && summary.parked.length === 0) return summary;
        // A node parked at a gate the forge can refuse (`failedOn`) may be sent back with nobody
        // acting, and only a controller that is still running can do it. So the run stays up.
        const forge = await this.parkedWhereForgeRefuses(summary);
        if (forge.length && !progressed && !(await this.anyRunning())) {
          const waiting = forge.join(", ");
          if (waiting !== toldWaiting) this.log(`waiting: ${waiting} ${forge.length === 1 ? "is" : "are"} parked at a gate the forge can refuse; this run stays up to act on what it reports (\`percheron stop\` ends it)`);
          toldWaiting = waiting;
        } else if (!progressed && !(await this.anyRunning())) {
          if (summary.pending.length === 0) return summary; // only parked left
          // Every pending node waits behind one a person has to move: polling changes nothing.
          const behind = await this.blockedBehind(summary);
          if (behind) {
            this.log(`stopping: ${behind.join("; ")}. Nothing else can start until a person acts; run again afterwards.`);
            return summary;
          }
          // pending but nothing running and no progress: wait one poll then retry
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      return await this.summary();
    } finally {
      await this.releaseClaims();
    }
  }

  /** The parked nodes whose gate sets `failedOn`: what the forge reports can move them, with no person. */
  private async parkedWhereForgeRefuses(summary: SettleSummary): Promise<string[]> {
    if (summary.parked.length === 0) return [];
    const states = await this.nodeStates();
    return summary.parked.filter((key) => {
      const at = states.get(key)?.parked?.gateStepId;
      const step = at ? this.steps.get(at) : undefined;
      return step?.kind === "human" && !!step.acceptance.failedOn;
    });
  }

  /**
   * When no pending node can start without a person: each is unstarted and
   * either is held itself (by the provider, or by `scheduling.holdWhen`) or
   * depends, directly or through other unstarted nodes, on a node that is
   * escalated, parked or held. One line per node saying what it waits on.
   * Null as soon as one pending node waits for anything else (a started step,
   * an earlier engagement, the provider's readiness).
   *
   * A provider hold counts because the graph is derived once per run: a hold
   * the provider reported at the start cannot lift while this run goes on, so
   * waiting on it would be waiting for ever (a run idled for two hours on
   * three nodes em still held after a reopen).
   */
  private async blockedBehind(summary: SettleSummary): Promise<string[] | null> {
    if (summary.pending.length === 0) return null;
    const states = await this.nodeStates();
    const byKey = new Map(this.graph.nodes.map((n) => [n.key, n]));
    const stopped = new Map<string, string>([
      ...summary.escalated.map((k) => [k, "escalated"] as const),
      ...summary.parked.map((k) => [k, "parked"] as const),
    ]);
    const unstarted = (key: string) => {
      const s = states.get(key);
      return !s || s.stepId === null;
    };
    // Held in its own right, whatever it depends on.
    const held = new Map<string, string>();
    for (const key of summary.pending) {
      if (!unstarted(key)) continue;
      const hold = byKey.get(key)?.meta["held"];
      if (hold) held.set(key, `is held by the provider (${hold}); release it there, or name \`transitions.onReopen\` in the spec and \`percheron reopen\` it`);
      else if (this.waveHold && !(states.get(key)?.generation ?? 0)) held.set(key, `is not started: ${this.waveHold}`);
    }
    const memo = new Map<string, string | null>();
    const why = (key: string): string | null => {
      if (memo.has(key)) return memo.get(key) ?? null;
      memo.set(key, null); // a dependency cycle is not a reason to stop
      let found: string | null = null;
      if (unstarted(key)) {
        for (const dep of byKey.get(key)?.dependsOn ?? []) {
          const state = stopped.get(dep) ?? (held.has(dep) ? "held" : undefined);
          found = state ? `${dep} (${state})` : summary.pending.includes(dep) ? why(dep) : null;
          if (found) break;
        }
      }
      memo.set(key, found);
      return found;
    };
    const lines: string[] = [];
    for (const key of summary.pending) {
      const w = why(key);
      if (w) lines.push(`${key} waits behind ${w}`);
      else if (held.has(key)) lines.push(`${key} ${held.get(key)}`);
      else return null;
    }
    return lines;
  }

  /**
   * `scheduling.holdWhen`: whether several nodes have stopped on what is likely
   * one question. Worked out once per tick and said once when it changes.
   */
  private async readWaveHold(states: Map<string, NodePipelineState>): Promise<void> {
    const cfg = this.spec.scheduling?.holdWhen;
    let hold: string | null = null;
    if (cfg?.escalatedAtStep !== undefined) {
      const at = new Map<string, string[]>();
      for (const node of this.graph.nodes) {
        const s = states.get(node.key);
        if (s?.terminal !== "escalated") continue;
        const step = s.escalatedAt ?? "(before it started)";
        at.set(step, [...(at.get(step) ?? []), node.key]);
      }
      for (const [step, keys] of at) {
        if (keys.length < cfg.escalatedAtStep) continue;
        hold = `${keys.length} nodes stand escalated at ${step} (${keys.join(", ")}). If it is one question, answer it once and send them back together: \`percheron reopen <spec> ${keys.join(" ")} --reason "<why>" --feedback "<the answer>"\``;
        break;
      }
    }
    if (!hold && cfg?.unruledInClass !== undefined) {
      const live = new Set(this.graph.nodes.map((n) => n.key));
      const byClass = new Map<string, Set<string>>();
      for (const st of foldDecisions((await this.deps.ledger.load()).events).values()) {
        if (st.status === "superseded" || st.rulings.length > 0 || !live.has(st.originNode)) continue;
        byClass.set(st.record.class, (byClass.get(st.record.class) ?? new Set()).add(st.originNode));
      }
      for (const [cls, nodes] of byClass) {
        if (nodes.size < cfg.unruledInClass) continue;
        hold = `${nodes.size} nodes have an unruled decision of class "${cls}" (${[...nodes].join(", ")}). Rule on them (\`percheron decisions\`), or write a standing rule for the class (\`percheron precedent-add\`)`;
        break;
      }
    }
    if (hold !== this.waveHold) this.log(hold ? `no new node is started: ${hold}` : "new nodes are started again: what held them has been dealt with");
    this.waveHold = hold;
  }

  /**
   * Give back every node this controller holds, so the next controller does
   * not wait out the claims of one that stopped on purpose. A controller that
   * dies writes nothing, and its claims lapse on their own.
   *
   * A release is written only over this controller's own claim, and on
   * condition that nothing was written about the node since that was read.
   * Written without the condition, a release that arrives late (the claim
   * lapsed while this loop was on its way round, and another controller took
   * the node) lands on top of the other's live claim and hides it: a third
   * controller then reads a claim that has ended and takes a node that is
   * held. `model/Claims.tla` has the run of events (`CondRelease`).
   */
  private async releaseClaims(): Promise<void> {
    const now = Date.now();
    const mine = [...this.held].filter(([, until]) => until > now).map(([nodeKey]) => nodeKey);
    this.held.clear();
    if (!mine.length) return;
    try {
      const { events, position } = await this.deps.ledger.load();
      const last = new Map<string, string>();
      for (const { event } of events) if (event.kind === "claimed") last.set(event.nodeKey, event.by);
      for (const nodeKey of mine) {
        if (last.get(nodeKey) !== this.claimId) continue; // already another's: nothing of ours to give back
        const res = await this.deps.ledger.append({ kind: "claimed", nodeKey, by: this.claimId, until: new Date(now).toISOString() }, { nodeKey, after: position });
        if (!res.ok) this.log(`${nodeKey}: not released: something was written about it first, and its claim is left to lapse`);
      }
    } catch (err) {
      this.log(`could not release claims: ${(err as Error).message}`);
    }
  }

  /**
   * Deliberate exit (`percheron stop`, SIGTERM): give every adapter the chance
   * to end what the controller's own process owns. Agents are not touched;
   * running checks are re-run on resume. The ledger needs nothing: every
   * state change was written through when it happened.
   */
  async shutdown(): Promise<void> {
    await this.releaseClaims();
    for (const adapter of new Set(Object.values(this.deps.adapters))) {
      await adapter.shutdown?.().catch((err: unknown) => this.log(`shutdown: ${(err as Error).message}`));
    }
  }

  /** Ask the adapter that writes the node's work to merge the base into its branch. Throws when it cannot be asked. */
  private async updateBase(node: WorkNode, state: NodePipelineState): Promise<{ base: string; from: string; to: string; merged: boolean; conflicts?: string[]; mergeRef?: string }> {
    const branch = state.refs["branch"];
    if (!branch) throw new Error(`reopen: "${node.key}" has no branch yet; there is nothing to bring the base into`);
    const base = state.refs["base"] ?? "main";
    const entry = this.steps.get(this.spec.pipeline.entry);
    const role = entry && "role" in entry ? this.spec.roles[entry.role] : undefined;
    const adapter = role ? this.adapter(role.adapter) : this.anyAdapter();
    if (!adapter.updateBase) throw new Error(`reopen: the ${adapter.info().id} adapter cannot bring a base into a branch; merge ${base} into ${branch} by hand, then reopen without --update-base`);
    return { base, ...(await adapter.updateBase(node.key, { branch, base })) };
  }

  /**
   * Operator action: a human reopens an ESCALATED node with a recorded reason.
   * The node re-enters the pipeline at the entry step on the next tick, at
   * round 0 and hop 0 (a reopen is a new traversal; the lifetime hop count is
   * kept on the record) but with its spend and last failure intact (the budget
   * guard stays honest; the failure rides into the retry as feedback).
   * The provider's business state is moved to `transitions.onReopen` first so
   * a provider hold (em: `held`) does not refuse the dispatch. Run it while
   * the controller is stopped: the ledger has one writer.
   *
   * A node that is under way and not escalated can be reopened too: a person
   * who stopped the controller to say something to the work has to be able to
   * say it. Any task still running on it is cancelled first. A node that has
   * not started has nothing to reopen. A node that is done is reopened only
   * when asked for by name (`done`): its work was accepted, so sending it back
   * is a decision. It goes through the pipeline again on its branch, its gate
   * wants an acceptance newer than the reopen, and nodes that depend on it and
   * have not started wait until it is done again.
   *
   * `feedback` reaches every agent that works on or judges the node from here
   * on, not only the one that redoes the work: a ruling the reviewer has not
   * seen is a defect to the reviewer. `updateBase` first brings the node's
   * branch up to date with its base, so a document corrected on the base is
   * what every role reads.
   */
  async reopen(nodeKey: string, reason: string, opts: { feedback?: string | null; by?: string; updateBase?: boolean; done?: boolean } = {}): Promise<void> {
    if (!this.graph) await this.plan();
    const refused = this.notReopenable(nodeKey, (await this.nodeStates()).get(nodeKey), opts);
    if (refused) throw new Error(`reopen: ${refused}`);
    const node = this.graph.nodes.find((n) => n.key === nodeKey)!;
    const state = (await this.nodeStates()).get(nodeKey)!;
    if (state.terminal !== "escalated") await this.cancelLive(state);
    // Before anything is recorded: if the base cannot be brought in, the node is left exactly as it was.
    const based = opts.updateBase ? await this.updateBase(node, state) : undefined;
    this.newGeneration(state);
    // The human may replace the recorded failure with their own context (the
    // cause was fixed elsewhere; what the retry must know) or clear it.
    if (opts.feedback === null) {
      delete state.refs["lastCheckFailure"];
      delete state.refs["humanNote"];
    } else if (typeof opts.feedback === "string") {
      state.refs["lastCheckFailure"] = `human note: ${opts.feedback}`;
      state.refs["humanNote"] = opts.feedback;
    }
    if (based) {
      await this.recordBase(nodeKey, based);
      if (!based.merged) {
        const note =
          this.conflictNote(based);
        state.refs["lastCheckFailure"] = state.refs["lastCheckFailure"] ? `${state.refs["lastCheckFailure"]}\n${note}` : note;
      }
      this.log(`${nodeKey}: base ${based.base} ${based.merged ? (based.from === based.to ? "was already in the branch" : `merged (${based.from.slice(0, 12)} -> ${based.to.slice(0, 12)})`) : `conflicts in ${based.conflicts?.length ?? 0} file(s); left for the agent`}`);
    }
    await this.deps.ledger.append({ kind: "reopened", nodeKey, summary: reason, by: this.human(opts.by) });
    await this.transitionBusiness(node, state, this.spec.work.transitions?.onReopen);
    await this.deps.ledger.setNodeState(state);
    this.log(`${nodeKey}: REOPENED by human: ${reason}`);
    await this.warnIfStillHeld(nodeKey);
  }

  /**
   * Operator action: reopen several nodes with one reason and one note, for a
   * question that stopped more than one of them. Every node is checked before
   * any is changed, so a mistyped key reopens nothing.
   */
  async reopenMany(nodeKeys: string[], reason: string, opts: { feedback?: string | null; by?: string; updateBase?: boolean; done?: boolean } = {}): Promise<string[]> {
    if (!this.graph) await this.plan();
    const keys = [...new Set(nodeKeys)];
    if (keys.length === 0) throw new Error("reopen: name at least one node");
    const states = await this.nodeStates();
    const problems = keys.map((k) => this.notReopenable(k, states.get(k), opts)).filter((p): p is string => !!p);
    if (problems.length) throw new Error(`reopen: ${problems.join("; ")}${keys.length > 1 ? "; nothing was reopened" : ""}`);
    for (const key of keys) await this.reopen(key, reason, opts);
    return keys;
  }

  /** Why a node cannot be reopened as asked, or null when it can. */
  private notReopenable(nodeKey: string, state: NodePipelineState | undefined, opts: { done?: boolean }): string | null {
    const node = this.graph.nodes.find((n) => n.key === nodeKey);
    if (!node) return `"${nodeKey}" is not a node of this engagement`;
    if (!state || (!state.terminal && state.stepId === null && !state.parked)) return `"${nodeKey}" has not started; there is nothing to reopen`;
    if (state.terminal !== "done") return null;
    if (!opts.done) {
      return `"${nodeKey}" is done; there is nothing to reopen. To send finished work back, say so with \`--done\`: it goes through the pipeline again on its branch, and its gate wants a new acceptance`;
    }
    // The controller adopts a provider's `merged` as done: without a state to move it to, the next run would finish the node again at once.
    if (node.meta["state"] === "merged" && !this.spec.work.transitions?.onReopen) {
      return `"${nodeKey}" is done and the provider records it as merged; the spec names no \`transitions.onReopen\`, so the next run would adopt it as done again. Add \`onReopen\` (em: planned), then reopen`;
    }
    return null;
  }

  /**
   * After a node was put back: if the provider still holds it, the next run
   * will not start it. The graph is derived again, so this is what the
   * provider says now, after `onReopen` was applied.
   */
  private async warnIfStillHeld(nodeKey: string): Promise<void> {
    let hold: string | undefined;
    try {
      const graph = await this.deps.provider.deriveGraph(this.providerConfig);
      this.graph = graph;
      hold = graph.nodes.find((n) => n.key === nodeKey)?.meta["held"];
    } catch (err) {
      this.log(`${nodeKey}: could not ask the provider whether it still holds the node: ${(err as Error).message}`);
      return;
    }
    if (!hold) return;
    const fix = this.spec.work.transitions?.onReopen
      ? "release the hold in the provider"
      : "the spec names no `transitions.onReopen`, so nothing moved it; add one (em: planned) and reopen again, or release the hold in the provider";
    this.log(`${nodeKey}: WARNING: the provider still holds this node (${hold}), so the next run will not start it: ${fix}`);
  }

  /** What an agent is told when its base no longer merges into its branch. */
  private conflictNote(based: { base: string; conflicts?: string[]; mergeRef?: string }): string {
    return (
      `The base branch ${based.base} has moved, and merging it into your branch conflicts in: ${based.conflicts?.join(", ") || "(files not named)"}. ` +
      `Run \`git merge ${based.mergeRef ?? `origin/${based.base}`}\`, resolve the conflicts so that both the base's changes and your work stand, and commit, before anything else.`
    );
  }

  private async recordBase(nodeKey: string, based: { base: string; from: string; to: string; merged: boolean; conflicts?: string[]; mergeRef?: string }): Promise<void> {
    const { mergeRef: _how, ...fact } = based;
    await this.deps.ledger.append({ kind: "base-updated", nodeKey, ...fact });
  }

  /**
   * Operator action: put an ESCALATED node back on the step it stopped at,
   * with a recorded reason. For a failure whose cause lay outside the work and
   * has been fixed: the session expired, a tool was missing, an apply could
   * not start. Nothing before the step runs again, so a check is re-run with
   * no agent task, and an apply runs the plan that was already approved. It is
   * the one way an `irreversible` step runs twice, and only a person can ask
   * for it; whether the saved plan still fits is for the step's own commands
   * to refuse. A new generation, as with `reopen`. The recorded failure stays
   * as it was. Run it while the controller is stopped.
   *
   * `at` names another step to resume at, for a node that stopped at an agent
   * step when what was wrong lay in a later check: the agent exited `blocked`
   * on a harness-side fault, the fault is fixed, and running the agent again
   * on finished work would spend a round and change nothing. It must be a
   * step of the pipeline, and no step is skipped by it: it cannot jump past a
   * human gate the node has not been through this time round, and it cannot
   * name an `irreversible` step other than the one the node stopped at.
   */
  async retry(nodeKey: string, reason: string, by?: string, opts: { at?: string } = {}): Promise<string> {
    if (!this.graph) await this.plan();
    const node = this.graph.nodes.find((n) => n.key === nodeKey);
    if (!node) throw new Error(`retry: "${nodeKey}" is not a node of this engagement`);
    const state = (await this.nodeStates()).get(nodeKey);
    if (!state || state.terminal !== "escalated") {
      throw new Error(`retry: "${nodeKey}" is not escalated (${state?.terminal ?? state?.stepId ?? "never started"})`);
    }
    const stopped = state.escalatedAt;
    if (!stopped || !this.steps.has(stopped)) {
      throw new Error(`retry: "${nodeKey}" has no step to go back to${stopped ? ` ("${stopped}" is not in the pipeline)` : " (it escalated before it started)"}; use \`percheron reopen\``);
    }
    const at = opts.at ?? stopped;
    if (at !== stopped) {
      const target = this.steps.get(at);
      if (!target) throw new Error(`retry: "${at}" is not a step of this pipeline (${this.stepOrder.join(", ")})`);
      if (target.kind === "check" && target.irreversible) {
        throw new Error(`retry: "${at}" is irreversible; it runs again only where the node stopped at it (it stopped at ${stopped})`);
      }
      const between = this.stepOrder.slice(this.stepOrder.indexOf(stopped) + 1, this.stepOrder.indexOf(at) + 1);
      const gate = between.find((id) => this.steps.get(id)?.kind === "human");
      if (gate) throw new Error(`retry: "${at}" lies beyond the gate ${gate}, which ${nodeKey} has not been through since it stopped at ${stopped}; a retry does not pass a gate`);
    }
    this.newGeneration(state);
    state.stepId = at;
    state.waiting = true;
    await this.deps.ledger.append({ kind: "reopened", nodeKey, summary: reason, stepId: at, by: this.human(by) });
    await this.transitionBusiness(node, state, this.spec.work.transitions?.onReopen);
    await this.deps.ledger.setNodeState(state);
    this.log(`${nodeKey}: RETRY of ${at} by human: ${reason}${at !== stopped ? ` (it stopped at ${stopped})` : ""}`);
    await this.warnIfStillHeld(nodeKey);
    return at;
  }

  /**
   * Operator action: the human at a PARKED gate says no. The gate's `failed`
   * route is taken (the spec decides: usually `escalate`, so a `reopen` with
   * feedback follows), the reason is recorded, and an optional note replaces
   * the recorded failure so the retry knows what the human rejected. The
   * observer never clears a gate the human has rejected: the node leaves the
   * parked state here. Run it while the controller is stopped.
   */
  async rejectGate(nodeKey: string, reason: string, opts: { feedback?: string } = {}): Promise<void> {
    if (!this.graph) await this.plan();
    const node = this.graph.nodes.find((n) => n.key === nodeKey);
    if (!node) throw new Error(`reject: "${nodeKey}" is not a node of this engagement`);
    const state = (await this.nodeStates()).get(nodeKey);
    if (!state?.parked) {
      throw new Error(`reject: "${nodeKey}" is not parked at a gate (${state?.terminal ?? state?.stepId ?? "never started"})`);
    }
    const step = this.steps.get(state.parked.gateStepId);
    if (!step || step.kind !== "human") throw new Error(`reject: gate step "${state.parked.gateStepId}" is not a human step`);
    const gateStepId = state.parked.gateStepId;
    delete state.parked;
    if (typeof opts.feedback === "string") {
      state.refs["lastCheckFailure"] = `human note: ${opts.feedback}`;
      state.refs["humanNote"] = opts.feedback;
    }
    await this.deps.ledger.append({ kind: "gate-rejected", nodeKey, stepId: gateStepId, summary: reason, by: this.human() });
    this.log(`${nodeKey}: gate ${gateStepId} REJECTED by human: ${reason}`);
    await this.route(node, state, gateStepId, step.on["failed"] ?? "escalate");
    await this.deps.ledger.setNodeState(state);
  }

  /**
   * Operator action: a named person signs off the nodes parked at a `sign-off`
   * gate. Every node is checked before any is changed. The name is recorded on
   * the ledger as the gate's evidence and kept in `refs.signedBy`, where the
   * steps after the gate can use it (`{node.signedBy}` in a check command). A
   * gate that waits for an observed fact, such as a merge, cannot be signed
   * off: the fact has to happen. Run it while the controller is stopped.
   */
  async acceptGates(nodeKeys: string[], by: string, opts: { note?: string } = {}): Promise<string[]> {
    if (!this.graph) await this.plan();
    if (!by.trim()) throw new Error("accept: a sign-off names the person giving it (--by)");
    const states = await this.nodeStates();
    const problems: string[] = [];
    const todo: Array<{ node: WorkNode; state: NodePipelineState; step: HumanStepSpec }> = [];
    for (const key of nodeKeys) {
      const node = this.graph.nodes.find((n) => n.key === key);
      const state = states.get(key);
      const step = state?.parked ? this.steps.get(state.parked.gateStepId) : undefined;
      if (!node) problems.push(`"${key}" is not a node of this engagement`);
      else if (!state?.parked || !step || step.kind !== "human") problems.push(`"${key}" is not parked at a gate (${state?.terminal ?? state?.stepId ?? "never started"})`);
      else if (step.acceptance.observer !== SIGN_OFF) problems.push(`"${key}" is parked at ${step.id}, which waits for ${step.acceptance.observer}, not for a sign-off`);
      else todo.push({ node, state, step });
    }
    if (problems.length) throw new Error(`accept: ${problems.join("; ")}`);
    for (const { node, state, step } of todo) {
      delete state.parked;
      state.refs["signedBy"] = by.trim();
      await this.deps.ledger.append({
        kind: "gate-cleared",
        nodeKey: node.key,
        stepId: step.id,
        evidence: [{ kind: "report", ref: `human/${by.trim()}`, summary: `signed off by ${by.trim()}${opts.note ? `: ${opts.note}` : ""}` }],
      });
      this.log(`${node.key}: gate ${step.id} signed off by ${by.trim()}`);
      await this.route(node, state, step.id, step.on["done"] ?? "node-done");
      await this.deps.ledger.setNodeState(state);
    }
    return todo.map((t) => t.node.key);
  }

  /** The nodes parked at a sign-off gate, in graph order. */
  async awaitingSignOff(): Promise<Array<{ nodeKey: string; stepId: string; summary: string }>> {
    if (!this.graph) await this.plan();
    const states = await this.nodeStates();
    return this.graph.nodes.flatMap((n) => {
      const step = states.get(n.key)?.parked ? this.steps.get(states.get(n.key)!.parked!.gateStepId) : undefined;
      return step?.kind === "human" && step.acceptance.observer === SIGN_OFF ? [{ nodeKey: n.key, stepId: step.id, summary: step.gate.summary }] : [];
    });
  }

  /**
   * Send a node back to the start of the pipeline as a new generation: round
   * and hops restart, spend and refs stay. maxHops bounds ONE traversal of the
   * pipeline. A reopen is a new traversal under a human's authority, so hops
   * restart; the lifetime count stays on the record for reporting (benchmark:
   * a reopened node at 15/16 hops died on its first step for nothing it did in
   * this generation).
   */
  private newGeneration(state: NodePipelineState): void {
    delete state.terminal;
    delete state.escalatedAt;
    delete state.activeTask;
    delete state.groupTasks;
    delete state.parked;
    state.stepId = null;
    state.round = 0;
    delete state.rounds;
    delete state.waiting;
    delete state.failures;
    delete state.loopbacks; // a person has looked: the same workspace is now a fresh start, not a lack of progress
    delete state.recheck;
    state.generation = (state.generation ?? 0) + 1;
    state.lifetimeHops = (state.lifetimeHops ?? 0) + state.hops;
    state.hops = 0;
  }

  /**
   * Take the node for this controller, or learn that another has it. A claim
   * this controller holds with more than half its life left is not rewritten.
   * Otherwise the ledger is read, a live claim by someone else means no, and
   * the claim is appended on condition that nothing was written about the
   * node since that read. `state` is the node as that read saw it, returned
   * whenever the claim was (re)written.
   */
  private async claim(nodeKey: string): Promise<{ ok: boolean; state?: NodePipelineState | null }> {
    const now = Date.now();
    if ((this.held.get(nodeKey) ?? 0) - now > this.claimTtlMs / 2) return { ok: true };
    const { events, nodes, position } = await this.deps.ledger.load();
    let last: Extract<LedgerEvent, { kind: "claimed" }> | undefined;
    for (const { event } of events) if (event.kind === "claimed" && event.nodeKey === nodeKey) last = event;
    const yieldTo = (who: string) => {
      if (this.yielded.get(nodeKey) !== who) this.log(`${nodeKey}: left to ${who}`);
      this.yielded.set(nodeKey, who);
      this.held.delete(nodeKey);
      return { ok: false };
    };
    if (last && last.by !== this.claimId && Date.parse(last.until) > now) return yieldTo(last.by);
    const until = new Date(now + this.claimTtlMs).toISOString();
    const res = await this.deps.ledger.append({ kind: "claimed", nodeKey, by: this.claimId, until }, { nodeKey, after: position });
    if (!res.ok) return yieldTo("another controller, which wrote first");
    if (!this.held.has(nodeKey)) this.log(`${nodeKey}: claimed by ${this.claimId}`);
    this.held.set(nodeKey, now + this.claimTtlMs);
    this.yielded.delete(nodeKey);
    return { ok: true, state: nodes.find((n) => n.nodeKey === nodeKey) ?? null };
  }

  /** Would the gate this node is parked at clear now? Reads only; `advanceHuman` does the clearing. */
  private async gateReady(node: WorkNode, state: NodePipelineState): Promise<boolean> {
    const step = state.parked ? this.steps.get(state.parked.gateStepId) : undefined;
    if (!step || step.kind !== "human") return true; // not a gate we understand: let `advance` say so
    if (step.acceptance.observer === SIGN_OFF) return false;
    if (step.acceptance.observer === DECISIONS_RULED) {
      return ![...foldDecisions((await this.deps.ledger.load()).events).values()].some((st) => st.originNode === node.key && st.status !== "superseded" && st.rulings.length === 0);
    }
    const candidate = state.refs[step.acceptance.candidateRef];
    const observer = this.deps.observers[step.acceptance.observer];
    if (!candidate || !observer) return !!candidate;
    const seen = await observer.check(this.acceptanceOf(step, state, candidate));
    return seen.satisfied || !!seen.refused; // either way the gate has something to do
  }

  /** What a gate's observer is asked: the candidate, and what the node knows that bears on it. */
  private acceptanceOf(step: HumanStepSpec, state: NodePipelineState, candidate: string): AcceptanceSpec {
    const head = /(?:^|\/)([0-9a-f]{40})$/.exec(state.refs["commit"] ?? "")?.[1];
    const actedOn = (state.refs[GATE_FACTS_ACTED] ?? "").split("\n").filter(Boolean);
    return {
      candidate,
      verdicts: step.acceptance.verdicts,
      evidenceRef: step.gate.evidenceRef ?? "",
      ...(state.refs["startedAt"] ? { notBefore: state.refs["startedAt"] } : {}),
      ...(state.refs["base"] ? { base: state.refs["base"] } : {}),
      ...(step.acceptance.failedOn
        ? { failedOn: step.acceptance.failedOn, actedOn, room: Math.max(0, GATE_FACTS_KEPT - actedOn.length), ...(head ? { head } : {}) }
        : {}),
    };
  }

  /** A done node's workspace is given back where keeping it costs something. Best effort: a failure is logged, never the node's. */
  private async releaseWorkspaces(node: WorkNode): Promise<void> {
    for (const adapter of new Set(Object.values(this.deps.adapters))) {
      if (!adapter.info().releaseWhenDone) continue;
      const kind = adapter.info().workspaceKinds[0] ?? "container";
      await adapter
        .releaseWorkspace({ id: node.key, kind, location: "" })
        .then(() => this.log(`${node.key}: workspace released`))
        .catch((err: unknown) => this.log(`${node.key}: could not release the workspace: ${(err as Error).message}`));
    }
  }

  /**
   * Standing rules from other engagements, for the classes this one declares.
   * The graph is advice: if it cannot be read, the run goes on with the rules
   * it last had (none, on a first read) and says so once.
   */
  private async readWide(): Promise<void> {
    if (!this.deps.precedents) return;
    try {
      const classes = this.spec.decisions?.classes;
      this.wide = (await this.deps.precedents.standing())
        .filter((p) => p.authority === "standing" && !p.validTo && p.scope.ref.id !== this.spec.name)
        .filter((p) => !classes || classes.includes(p.class) || p.everyClass);
      if (this.wideFailed) this.log("precedents: the graph answers again");
      this.wideFailed = false;
    } catch (err) {
      if (!this.wideFailed) this.log(`precedents: standing rules from other engagements could not be read (${(err as Error).message}); going on without them`);
      this.wideFailed = true;
    }
  }

  /** Every precedent a task here is handed: this engagement's, its upstreams', then other engagements' standing rules. */
  private precedentsInForce(events: LedgerEventRecord[], index?: DecisionIndex): Precedent[] {
    return mergePrecedents(foldPrecedents(events, index), [...this.upstream.flatMap((imp) => imp.precedents), ...this.wide]);
  }

  private async readUpstream(): Promise<void> {
    this.upstream = [];
    for (const source of this.deps.upstream ?? []) this.upstream.push(foldUpstream(source, await source.load()));
  }

  /**
   * How each earlier engagement stands, read now: what it would hand on, how
   * much of that is ruled, and which nodes here are waiting on it and why.
   */
  async upstreamStatus(): Promise<Array<{ engagement: string; decisions: number; unruled: number; settled: number; nodes: number; waiting: Array<{ nodeKey: string; why: string[] }> }>> {
    if (!this.graph) await this.plan();
    await this.readUpstream();
    return this.upstream.map((imp) => ({
      engagement: imp.engagement,
      decisions: imp.states.length,
      unruled: imp.states.filter((st) => st.rulings.length === 0).length,
      settled: [...imp.liveNodes].filter((k) => imp.nodes.get(k)?.terminal === "done" || imp.nodes.get(k)?.parked).length,
      nodes: imp.liveNodes.size,
      waiting: this.graph.nodes.map((n) => ({ nodeKey: n.key, why: upstreamBlockers(imp, n.key) })).filter((w) => w.why.length > 0),
    }));
  }

  /**
   * A decision this engagement was handed from an earlier one has changed
   * there (a person overruled it, or the earlier work was redone and chose
   * differently). The nodes dispatched with the old version go back through
   * the pipeline, with every started node downstream of them, told what
   * changed. They do not start again until the earlier work is settled: see
   * `dispatchable`. Each change is acted on once.
   */
  private async sendBackForUpstream(states: Map<string, NodePipelineState>): Promise<boolean> {
    const { events } = await this.deps.ledger.load();
    const acked = acknowledgedVersions(events);
    const direct = new Map<string, DecisionState[]>();
    for (const node of this.graph.nodes) {
      const changed = changedInputs(node.key, events, this.upstream);
      const ack = acked.get(node.key);
      if (changed.some((st) => (ack?.get(st.record.ref.id) ?? 0) < versionOf(st.record.ref))) direct.set(node.key, changed);
    }
    if (direct.size === 0) return false;
    const started = (key: string) => {
      const s = states.get(key);
      return !!s && (s.stepId !== null || s.terminal !== undefined || (s.generation ?? 0) > 0);
    };
    for (const node of this.graph.nodes) {
      const state = states.get(node.key);
      if (!state || !started(node.key)) continue;
      const up = upstreamOf(this.graph, node.key);
      const causes = [...(direct.get(node.key) ?? []), ...[...direct].filter(([k]) => up.has(k)).flatMap(([, v]) => v)];
      if (causes.length === 0) continue;
      const lines = [...new Set(causes.map(renderChanged))];
      const block =
        `${UPSTREAM_CHANGED}\n${lines.join("\n")}\n` +
        "Redo the work that rested on the old choices. These decisions are settled and must not be re-decided.";
      // Rulings made in this engagement that the node has not rerun for yet are kept; an older note of this kind is replaced.
      const earlier = state.refs["lastCheckFailure"] ?? "";
      const kept = earlier.includes(UPSTREAM_CHANGED) ? earlier.slice(0, earlier.indexOf(UPSTREAM_CHANGED)).trimEnd() : earlier.startsWith("ruling on decision ") ? earlier : "";
      state.refs["lastCheckFailure"] = kept ? `${kept}\n\n${block}` : block;
      const mine = direct.get(node.key);
      const why = mine ? "was handed a decision that has since changed in an earlier engagement" : "downstream of a node that was";
      if (state.stepId === null && !state.terminal && (state.generation ?? 0) > 0) {
        this.log(`${node.key}: already waiting to rerun; the change is added to its feedback`);
      } else {
        await this.cancelLive(state);
        this.newGeneration(state);
        await this.deps.ledger.append({ kind: "reopened", nodeKey: node.key, summary: why, by: this.self() });
        await this.transitionBusiness(node, state, this.spec.work.transitions?.onReopen);
        this.log(`${node.key}: REOPENED (${why})`);
      }
      if (mine) {
        await this.deps.ledger.append({
          kind: "inputs-changed",
          nodeKey: node.key,
          decisions: mine.map((st) => ({ kind: "decision" as const, id: st.record.ref.id, version: st.record.ref.version ?? "1" })),
        });
      }
      await this.deps.ledger.setNodeState(state);
    }
    return true;
  }

  /**
   * The review queue: every decision on the ledger, the ones awaiting a ruling
   * first. A decision is `orphaned` when the node that made it is no longer in
   * the graph (the plan dropped it, or the model no longer has that slice):
   * nothing can rerun or withdraw it, so it is kept on the record and left out
   * of the queue.
   */
  async decisions(): Promise<Array<DecisionState & { consumers: number; orphaned: boolean }>> {
    if (!this.graph) await this.plan();
    const { events } = await this.deps.ledger.load();
    const live = new Set(this.graph.nodes.map((n) => n.key));
    return reviewOrder(foldDecisions(events), events).map((d) => ({ ...d, orphaned: !live.has(d.originNode) }));
  }

  /**
   * Operator action: a human rules on one decision. See `ruleMany`, which this
   * calls with a batch of one.
   */
  async rule(decisionId: string, input: RulingInput, opts: { dryRun?: boolean } = {}): Promise<{ ruling: Ruling; reopened: string[]; direct: string[]; downstream: string[] }> {
    const res = await this.ruleMany([{ decision: decisionId, ...input }], opts);
    return { ruling: res.rulings[0]!, reopened: res.reopened, direct: res.direct, downstream: res.downstream };
  }

  /**
   * Operator action: a review session. Every ruling is checked before any is
   * written, so a mistake in one line leaves the ledger untouched. `confirm`
   * and `confirm-with-exception` are recorded and change nothing else.
   * `overrule` replaces the choice (with another of the options, or with the
   * person's own) and raises the decision's version. Then, once for the whole
   * batch, the nodes whose work rests on an old version are sent back through
   * the pipeline: those handed it at dispatch, the node that made it, and
   * every started node downstream of either. Each goes back once, told about
   * every ruling that touches it. Nodes that consumed none of the overruled
   * decisions are not touched. `dryRun` reports what would be reopened and
   * writes nothing. Run it while the controller is stopped.
   */
  async ruleMany(
    inputs: Array<RulingInput & { decision: string }>,
    opts: { dryRun?: boolean } = {},
  ): Promise<{ rulings: Ruling[]; reopened: string[]; direct: string[]; downstream: string[] }> {
    if (!this.graph) await this.plan();
    if (inputs.length === 0) throw new Error("rule: nothing to rule on");
    const before = await this.deps.ledger.load();
    let events = before.events;
    const rulings: Ruling[] = [];
    const feedbackFor = new Map<string, string>(); // decision id -> what a rerun is told
    const ruledAt = new Date().toISOString();
    const problems: string[] = [];
    for (const raw of inputs) {
      let input = raw;
      const decisionId = input.decision;
      const st = foldDecisions(events).get(decisionId);
      const bad = (why: string) => void problems.push(`${decisionId}: ${why}`);
      if (!st) {
        const owner = (this.deps.upstream ?? []).find((u) => decisionId.startsWith(`${u.engagement}/`));
        bad(owner ? `belongs to the earlier engagement ${owner.engagement}; rule on it there` : "no such decision on the ledger");
        continue;
      }
      if (st.status === "superseded") { bad("superseded; the step that made it no longer makes it"); continue; }
      if (input.outcome !== "confirm" && !input.reason?.trim()) { bad(`${input.outcome} needs a reason; it becomes the rerun's feedback and the precedent's text`); continue; }
      let written: Ruling["replacementOption"];
      if (input.outcome === "overrule") {
        const ids = st.record.options.map((o) => o.id);
        if (input.replacementText?.trim()) {
          if (input.replacementChoice) { bad("give an existing option or your own text, not both"); continue; }
          let n = 1;
          while (ids.includes(`human-${n}`)) n += 1;
          written = { id: `human-${n}`, text: input.replacementText.trim() };
          input = { ...input, replacementChoice: written.id };
        } else if (!input.replacementChoice || !ids.includes(input.replacementChoice)) {
          bad(`overrule needs a replacement choice, one of: ${ids.join(", ")}; or your own text`);
          continue;
        } else if (input.replacementChoice === st.record.choice) {
          bad(`"${input.replacementChoice}" is already the choice in force; use confirm`);
          continue;
        }
      }
      const ruling: Ruling = {
        ref: { kind: "ruling", id: `${decisionId}#r${st.rulings.length + 1}` },
        decision: { ...st.record.ref },
        outcome: input.outcome,
        ...(input.outcome === "overrule" && input.replacementChoice ? { replacementChoice: input.replacementChoice } : {}),
        ...(written ? { replacementOption: written } : {}),
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        effect: input.effect ?? "this-decision",
        ruledBy: { kind: "actor", id: `human/${input.by ?? "operator"}` },
        ruledAt,
        via: input.via ?? "cli",
      };
      rulings.push(ruling);
      events = [...events, { at: ruledAt, event: { kind: "ruled", ruling } }];
      if (ruling.outcome === "overrule") {
        const options = [...st.record.options, ...(written ? [written] : [])];
        const text = (id: string) => options.find((o) => o.id === id)?.text ?? id;
        feedbackFor.set(
          decisionId,
          `ruling on decision ${decisionId} ("${st.record.question}"): a human overruled the choice ` +
            `"${text(st.record.choice)}" and chose "${text(ruling.replacementChoice!)}" instead. Reason: ${ruling.reason}.`,
        );
      }
    }
    if (problems.length) throw new Error(`rule: ${problems.join("; ")}`);

    // Which nodes rest on a version that is no longer in force, and on which rulings.
    const after = foldDecisions(events);
    const states = new Map(before.nodes.map((n) => [n.nodeKey, n]));
    const direct = new Set<string>();
    const downstream = new Set<string>();
    const touching = new Map<string, string[]>(); // node -> feedback lines
    for (const [decisionId, line] of feedbackFor) {
      const stale = staleNodes(after.get(decisionId)!, this.graph, before.events, states);
      for (const key of stale.direct) direct.add(key);
      for (const key of stale.downstream) downstream.add(key);
      for (const key of [...stale.direct, ...stale.downstream]) touching.set(key, [...(touching.get(key) ?? []), line]);
    }
    for (const key of direct) downstream.delete(key);
    const inOrder = (set: Set<string>) => this.graph.nodes.map((n) => n.key).filter((k) => set.has(k));
    const result = { rulings, reopened: inOrder(new Set([...direct, ...downstream])), direct: inOrder(direct), downstream: inOrder(downstream) };
    if (opts.dryRun) return result;

    for (const ruling of rulings) {
      await this.deps.ledger.append({ kind: "ruled", ruling });
      if (ruling.outcome !== "overrule") this.log(`${ruling.decision.id}: ${ruling.outcome} by ${ruling.ruledBy.id}`);
    }
    for (const key of result.reopened) {
      const node = this.graph.nodes.find((n) => n.key === key)!;
      const state = states.get(key)!;
      const feedback =
        `${touching.get(key)!.join("\n")}\n` +
        "Redo the work that rested on the old choices. These decisions are settled and must not be re-decided.";
      // A node an earlier session sent back and that has not rerun yet hears both sessions.
      const earlier = state.refs["lastCheckFailure"];
      state.refs["lastCheckFailure"] = earlier?.startsWith("ruling on decision ") ? `${earlier}\n\n${feedback}` : feedback;
      const why = direct.has(key) ? "consumed an overruled decision" : "downstream of a node that consumed one";
      if (state.stepId === null && !state.terminal && (state.generation ?? 0) > 0) {
        await this.deps.ledger.setNodeState(state);
        this.log(`${key}: already waiting to rerun; this session's rulings added to its feedback`);
        continue;
      }
      await this.cancelLive(state);
      this.newGeneration(state);
      await this.deps.ledger.append({ kind: "reopened", nodeKey: key, summary: `ruling session of ${rulings.length}: ${why}` });
      await this.transitionBusiness(node, state, this.spec.work.transitions?.onReopen);
      await this.deps.ledger.setNodeState(state);
      this.log(`${key}: REOPENED by ruling (${why})`);
    }
    if (feedbackFor.size) this.log(`${feedbackFor.size} decision(s) overruled; ${result.reopened.length} node(s) reopened`);
    return result;
  }

  /** Precedents in force, and how rulings have gone per decision class. */
  async precedents(): Promise<{ precedents: Precedent[]; rates: ClassRate[] }> {
    const { events } = await this.deps.ledger.load();
    const index = foldDecisions(events);
    return { precedents: foldPrecedents(events, index), rates: classRates(index) };
  }

  /**
   * Operator action: a person writes a standing rule for a class of decision.
   * It is in force at once (the person writing it is the one ratifying it) and
   * is handed to every later dispatch. It does not reopen anything: rule on the
   * decisions it contradicts to send their work back. `everyClass`: a decision
   * of any class may be filed under it (`applies`), not only one of its own.
   */
  async addStandingRule(input: { class: string; statement: string; by?: string; from?: string[]; everyClass?: boolean }): Promise<Precedent> {
    const classes = this.spec.decisions?.classes;
    if (classes && !classes.includes(input.class)) throw new Error(`precedent: class "${input.class}" is not one of the engagement's decision classes (${classes.join(", ")})`);
    if (!input.statement.trim()) throw new Error("precedent: the rule needs a statement");
    const { events } = await this.deps.ledger.load();
    const index = foldDecisions(events);
    const rulings = (input.from ?? []).flatMap((id) => {
      const st = index.get(id);
      if (!st) throw new Error(`precedent: no decision "${id}" on the ledger`);
      return st.rulings.map((r) => ({ ...r.ref }));
    });
    const n = events.filter((e) => e.event.kind === "rule-proposed").length + 1;
    const by = { kind: "actor" as const, id: `human/${input.by ?? "operator"}` };
    const rule: Precedent = {
      ref: { kind: "rule", id: `${this.spec.name}/${input.class}/${n}` },
      class: input.class,
      ...(input.everyClass ? { everyClass: true } : {}),
      scope: { level: "engagement", ref: { kind: "engagement", id: this.spec.name } },
      statement: input.statement.trim(),
      turnedOn: (input.from ?? []).map((id) => index.get(id)!.record.question),
      support: { rulings, confirm: 0, overrule: 0, exception: 0 },
      authority: "standing",
      validFrom: new Date().toISOString(),
    };
    await this.deps.ledger.append({ kind: "rule-proposed", rule });
    await this.deps.ledger.append({ kind: "rule-ratified", rule: { ...rule.ref }, by });
    this.log(`${rule.ref.id}: standing rule ratified by ${by.id}`);
    return rule;
  }

  /** Operator action: a standing rule no longer holds. It stays on the record and stops being handed out. */
  async retireRule(ruleId: string, reason: string, by?: string): Promise<void> {
    const { precedents } = await this.precedents();
    if (!precedents.some((p) => p.authority === "standing" && p.ref.id === ruleId)) throw new Error(`precedent: no standing rule "${ruleId}" in force`);
    if (!reason.trim()) throw new Error("precedent: retiring a rule needs a reason");
    await this.deps.ledger.append({ kind: "rule-retired", rule: { kind: "rule", id: ruleId }, by: { kind: "actor", id: `human/${by ?? "operator"}` }, reason: reason.trim() });
    this.log(`${ruleId}: retired: ${reason.trim()}`);
  }

  /**
   * Stop whatever a node has running before it is sent back. Where the
   * adapter cannot stop a task (`guarantees.cancel` false) or the cancel
   * fails, the controller does not pretend: it says so, and marks the task
   * abandoned, so its eventual result is collected and ignored.
   */
  private async cancelLive(state: NodePipelineState): Promise<void> {
    const live: Array<{ ref: TaskRef; stepId: string }> = [
      ...(state.activeTask ? [{ ref: state.activeTask, stepId: state.stepId ?? "?" }] : []),
      ...Object.entries(state.groupTasks ?? {}).filter(([, g]) => !g.exit).map(([stepId, g]) => ({ ref: g.ref, stepId })),
    ];
    for (const { ref, stepId } of live) await this.stopOrAbandon(state, stepId, ref, "not-cancellable");
  }

  private adapterFor(ref: TaskRef): Adapter {
    return Object.values(this.deps.adapters).find((a) => a.info().id === ref.adapterId) ?? this.anyAdapter();
  }

  /** Cancel a task where the adapter can; otherwise (or on a failed cancel) abandon it, said plainly. */
  private async stopOrAbandon(state: NodePipelineState, stepId: string, ref: TaskRef, reason: AbandonReason): Promise<void> {
    if (state.taskDeadlines) {
      delete state.taskDeadlines[ref.id];
      if (!Object.keys(state.taskDeadlines).length) delete state.taskDeadlines;
    }
    const adapter = this.adapterFor(ref);
    const info = adapter.info();
    let detail: string;
    if (info.guarantees.cancel) {
      try {
        await adapter.cancel(ref);
        return;
      } catch (err) {
        detail = `cancel failed (${(err as Error).message})`;
      }
    } else {
      detail = `${info.id} cannot stop a task`;
    }
    detail += "; it may still be running and writing in the node's workspace. Its result will be collected and ignored";
    this.log(`${state.nodeKey}: could not stop task ${ref.id} (${stepId}): ${detail}`);
    (state.abandoned ??= []).push({ ref, stepId, reason, since: new Date().toISOString() });
    await this.deps.ledger.append({ kind: "abandoned", nodeKey: state.nodeKey, stepId, task: ref, reason, detail });
  }

  /**
   * Poll abandoned tasks; record each that has exited, route none. True when
   * any was collected or given up on.
   *
   * A task is polled until it exits, however long it runs. One the adapter
   * cannot report on is not polled forever: when `status()` says the task is
   * unknown (its record or the state directory is gone), or has failed on
   * every poll for ABANDONED_UNREADABLE_MS (counted from the first failure
   * of the run of failures, `failingSince`; one answer clears it), the entry
   * is dropped and recorded as an `abandoned-exited` with exit `failed` and
   * an `abandoned-lost` violation. Nothing is routed either way.
   */
  private async collectAbandoned(state: NodePipelineState): Promise<boolean> {
    const still: NonNullable<NodePipelineState["abandoned"]> = [];
    let collected = false;
    for (const a of state.abandoned ?? []) {
      let status: TaskStatus;
      try {
        status = await this.adapterFor(a.ref).status(a.ref);
      } catch (err) {
        // Anything can be thrown, a bare string included; reading it must not throw in turn.
        const why = (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "";
        const failingSince = a.failingSince ?? new Date().toISOString();
        const age = Date.now() - Date.parse(failingSince);
        const unknown = /\bunknown task\b/i.test(why);
        if (!unknown && !(age > ABANDONED_UNREADABLE_MS)) { still.push({ ...a, failingSince }); continue; }
        const violation = unknown
          ? `abandoned-lost: the adapter no longer knows task ${a.ref.id} (${why}); it is not polled again`
          : `abandoned-lost: the status of task ${a.ref.id} could not be read for ${Math.round(age / 3_600_000)}h (${why}); it is not polled again`;
        await this.deps.ledger.append({ kind: "abandoned-exited", nodeKey: state.nodeKey, stepId: a.stepId, task: a.ref, exit: "failed", artifacts: [], violations: [violation] });
        this.log(`${state.nodeKey}: abandoned task ${a.ref.id} (${a.stepId}) dropped: ${violation}`);
        collected = true;
        continue;
      }
      if (status.state !== "exited") {
        // It answered: whatever run of failures there was is over.
        const { failingSince: _over, ...answered } = a;
        still.push(answered);
        continue;
      }
      const { exit, artifacts, violations } = status.result;
      await this.deps.ledger.append({
        kind: "abandoned-exited", nodeKey: state.nodeKey, stepId: a.stepId, task: a.ref, exit, artifacts,
        ...(violations?.length ? { violations } : {}),
      });
      // What it spent was spent: the node's budget stays honest.
      for (const k of ["usd", "tokens", "wallClockMs"] as const) {
        const v = status.result.spend[k];
        if (v) state.spend[k] = (state.spend[k] ?? 0) + v;
      }
      this.log(`${state.nodeKey}: abandoned task ${a.ref.id} (${a.stepId}) exited ${exit}; result ignored`);
      collected = true;
    }
    if (still.length) state.abandoned = still;
    else delete state.abandoned;
    return collected;
  }

  /**
   * Note the controller's own deadline for a task whose adapter cannot stop
   * one. An adapter that kills at the deadline needs nothing from here.
   */
  private watchDeadline(state: NodePipelineState, adapter: Adapter, ref: TaskRef, limits: TaskRequest["limits"]): void {
    const ms = limits?.timeoutMs;
    if (ms === undefined || adapter.info().guarantees.deadline === "harness") return;
    (state.taskDeadlines ??= {})[ref.id] = { at: new Date(Date.now() + ms).toISOString(), ms };
  }

  /**
   * `status()`, with the controller's deadline sweep. A task past a deadline
   * the controller keeps is stopped if the adapter can, abandoned if not, and
   * reported as a `failed` exit with a `timeout` violation; whatever it
   * produces later is not this step's result. A task found finished is taken
   * as finished, even if it is polled late: the controller cannot tell when
   * it ended, and its result is real.
   */
  private async pollTask(state: NodePipelineState, stepId: string, adapter: Adapter, ref: TaskRef): Promise<TaskStatus> {
    const status = await adapter.status(ref);
    const due = state.taskDeadlines?.[ref.id];
    if (status.state === "exited" || !due || Date.now() <= Date.parse(due.at)) {
      if (status.state === "exited" && due && state.taskDeadlines) {
        delete state.taskDeadlines[ref.id];
        if (!Object.keys(state.taskDeadlines).length) delete state.taskDeadlines;
      }
      return status;
    }
    const how = adapter.info().guarantees.cancel ? "cancelled by the controller" : "abandoned by the controller, which cannot stop it; later output is ignored";
    await this.stopOrAbandon(state, stepId, ref, "timeout");
    return {
      state: "exited",
      result: { exit: "failed", artifacts: [], spend: {}, violations: [`timeout: still running after ${due.ms}ms; ${how}`] },
    };
  }

  /**
   * The decisions in force for a task on this node. They reach the agent as a
   * file at the head of its reading list (or as a fact, on an adapter with no
   * evidence store), and the manifest of exactly which versions were handed
   * over goes on the task and on the ledger. Nothing in force: no file, no
   * manifest.
   */
  private async decisionInputs(
    node: WorkNode,
    state: NodePipelineState,
    stepId: string,
    adapter: Adapter,
    context: NodeContext,
  ): Promise<InputManifest | undefined> {
    const { events } = await this.deps.ledger.load();
    if (this.upstream.length === 0 && this.wide.length === 0 && !events.some((e) => e.event.kind === "decided" || e.event.kind === "rule-ratified")) return undefined;
    const index = foldDecisions(events);
    // Earlier engagements first: their decisions are the ground this one stands on.
    const visible = [
      ...this.upstream.flatMap((imp) => importedFor(imp, node.key)),
      ...visibleTo(index, this.graph, node.key, this.spec.decisions?.handover ?? "direct"),
    ];
    const precedents = this.precedentsInForce(events, index);
    if (visible.length === 0 && precedents.length === 0) return undefined;
    const run = `${stepId}-g${state.generation ?? 0}r${state.round}`;
    const hand = async (name: string, body: string, fact: string, key: string) => {
      const ref = adapter.recordEvidence ? await adapter.recordEvidence(node.key, `${name}-${run}.json`, body).catch(() => undefined) : undefined;
      if (ref) context.briefRefs = [...context.briefRefs, ref];
      else context.facts[fact] = JSON.stringify(JSON.parse(body)[key]);
    };
    // Rules before cases: an agent should meet the house rules first.
    if (precedents.length) await hand("precedents-in-force", renderPrecedents(precedents, this.spec.name), "precedentsInForce", "precedents");
    if (visible.length) await hand("decisions-in-force", renderInForce(visible, { nodeKey: node.key, stepId }), "decisionsInForce", "decisions");
    return manifestOf(visible, precedents);
  }

  /** A step that must write decisions is told how, and which classes the engagement allows. */
  private decisionBrief(step: AgentStepSpec, context: NodeContext): void {
    if (!step.produces.includes("decision")) return;
    context.briefRefs = [...context.briefRefs, DECISIONS_CONTRACT];
    const classes = this.spec.decisions?.classes;
    if (classes) context.facts["decisionClasses"] = classes.join(",");
  }

  /** A step that reports findings is told which classes the engagement files them under. */
  private findingBrief(step: AgentStepSpec, context: NodeContext): void {
    const classes = this.spec.findings?.classes;
    if (classes && step.produces.includes("findings")) context.facts["findingClasses"] = classes.join(",");
  }

  /**
   * Read the `decision` artifact a step wrote. Returns the records to store
   * and what was refused, or a failure when the artifact is not a list at all:
   * a step that declares decisions and writes something unreadable has not met
   * its exit contract.
   */
  private async harvestDecisions(
    node: WorkNode,
    state: NodePipelineState,
    step: AgentStepSpec,
    artifacts: Artifact[],
  ): Promise<{ records: DecisionRecord[]; dropped: string[]; withdrawn: string[]; unpinned?: string[] } | { failure: string } | null> {
    const artifact = artifacts.find((a) => a.kind === "decision");
    if (!artifact) return null;
    const { readFile } = await import("node:fs/promises");
    const raw = parseDecisionArtifact(await readFile(artifact.ref, "utf8").catch(() => ""));
    if (!raw) {
      return { failure: `${step.id}: the decision artifact (${artifact.ref}) is not a JSON list of decisions. Write a JSON array, empty if you made none.` };
    }
    const role = this.spec.roles[step.role];
    const rules = this.precedentsInForce((await this.deps.ledger.load()).events)
      .filter((p) => p.authority === "standing")
      .map((p) => ({ id: p.ref.id, class: p.class, ...(p.everyClass ? { everyClass: true } : {}) }));
    const normal = normalizeDecisions(raw, {
      rules,
      engagement: this.spec.name,
      nodeKey: node.key,
      role: step.role,
      ...(role?.model ? { model: role.model } : {}),
      run: { kind: "run", id: this.taskKey(node, state, step.id) },
      ...(this.spec.decisions?.classes ? { classes: this.spec.decisions.classes } : {}),
      now: new Date().toISOString(),
    });
    // Pin what each decision cites, as the step left it. A pin that cannot be taken is only a pin not taken.
    try {
      const adapter = this.workAdapter();
      const ws = await adapter.provisionWorkspace(node.key, {
        ...(state.refs["branch"] ? { branch: state.refs["branch"] } : {}),
        ...(state.refs["base"] ? { base: state.refs["base"] } : {}),
      });
      const read = async (path: string): Promise<string | null> => {
        const res = await adapter.exec(ws, ["cat", "--", path]);
        return res.exitCode === 0 ? res.stdout : null;
      };
      const { records, missing } = await pinBasis(normal.records, read);
      return { ...normal, records, ...(missing.length ? { unpinned: missing } : {}) };
    } catch {
      return normal;
    }
  }

  /** Store one step's batch. Versions are settled against what the ledger already holds. */
  private async recordDecisions(node: WorkNode, step: AgentStepSpec, harvest: { records: DecisionRecord[]; dropped: string[]; withdrawn: string[]; unpinned?: string[] }): Promise<void> {
    const { events } = await this.deps.ledger.load();
    const index = foldDecisions(events);
    // A withdrawal counts only for an unruled decision this same step made.
    const withdrawn = harvest.withdrawn.filter((id) => {
      const st = index.get(id);
      return !!st && st.originNode === node.key && st.originStep === step.id && st.rulings.length === 0 && st.status === "in-force";
    });
    const stored = admit(index, node.key, step.id, harvest.records, withdrawn);
    const ignored = harvest.records.length - stored.length;
    const dropped = [...harvest.dropped, ...(ignored ? [`${ignored} decision(s) not stored: a human has already ruled on them`] : [])];
    await this.deps.ledger.append({
      kind: "decided",
      nodeKey: node.key,
      stepId: step.id,
      decisions: stored,
      ...(dropped.length ? { dropped } : {}),
      ...(withdrawn.length ? { withdrawn } : {}),
      ...(harvest.unpinned?.length ? { unpinned: harvest.unpinned } : {}),
    });
    // A decision that only applies a standing rule is filed under that rule, out of the review queue.
    const filed = stored.filter((d) => d.applies);
    for (const d of filed) {
      await this.deps.ledger.append({
        kind: "ruled",
        ruling: {
          ref: { kind: "ruling", id: `${d.ref.id}#r1` },
          decision: { ...d.ref },
          outcome: "confirm",
          effect: "this-decision",
          ruledBy: { kind: "actor", id: `rule/${d.applies!.id}` },
          ruledAt: new Date().toISOString(),
          via: "standing-rule",
        },
      });
    }
    this.log(
      `${node.key}: ${step.id} recorded ${stored.length} decision(s)` +
        `${filed.length ? `, ${filed.length} filed under a standing rule` : ""}${withdrawn.length ? `, ${withdrawn.length} withdrawn` : ""}${dropped.length ? `, ${dropped.length} note(s)` : ""}`,
    );
    for (const d of dropped) this.log(`${node.key}:   ${d}`);
  }

  async summary(): Promise<SettleSummary> {
    const states = await this.nodeStates();
    const out: SettleSummary = { done: [], escalated: [], parked: [], pending: [] };
    for (const node of this.graph.nodes) {
      const s = states.get(node.key);
      if (s?.terminal === "done") out.done.push(node.key);
      else if (s?.terminal === "escalated") out.escalated.push(node.key);
      else if (s?.parked) out.parked.push(node.key);
      else out.pending.push(node.key);
    }
    return out;
  }

  // ----- per-node state machine -----

  private async advance(
    node: WorkNode,
    state: NodePipelineState,
    states: Map<string, NodePipelineState>,
  ): Promise<void> {
    // Not started: first adopt business reality (fresh-ledger resume must be
    // idempotent against the provider's own ledger — a merged slice is never
    // re-dispatched, an awaiting-merge slice re-parks at its gate).
    if (state.stepId === null) {
      const biz = node.meta["state"];
      if (biz === "merged") {
        state.terminal = "done";
        await this.deps.ledger.append({
          kind: "exited", nodeKey: node.key, stepId: "adopt:merged", exit: "done", artifacts: [],
        });
        this.log(`${node.key}: adopted provider state "merged": DONE`);
        return;
      }
      if (biz === "gap") {
        state.terminal = "escalated";
        await this.deps.ledger.append({
          kind: "escalated", nodeKey: node.key, summary: 'adopted provider state "gap"',
        });
        await this.announce("escalated", node, { reason: "the provider reports this node as a gap in the plan" });
        return;
      }
      if (biz === "awaiting-merge") {
        const gateStep = this.spec.pipeline.steps.find((s) => s.kind === "human" && !isBuiltInGate(s.acceptance.observer));
        if (gateStep) {
          if (node.meta["branch"]) state.refs["branch"] = node.meta["branch"] as string;
          state.stepId = gateStep.id;
          state.parked = { gateStepId: gateStep.id, since: new Date().toISOString() };
          await this.deps.ledger.append({ kind: "gate-parked", nodeKey: node.key, stepId: gateStep.id });
          this.log(`${node.key}: adopted provider state "awaiting-merge": re-parked at ${gateStep.id}`);
          await this.announce("gate-parked", node, { step: gateStep.id, reason: gateStep.kind === "human" ? gateStep.gate.summary : `waiting at ${gateStep.id}` });
          return;
        }
      }
      if (!(await this.dispatchable(node, states))) return;
      if (node.meta["branch"]) state.refs["branch"] = node.meta["branch"] as string;
      if (node.meta["base"]) state.refs["base"] = node.meta["base"] as string;
      state.refs["startedAt"] = new Date().toISOString(); // a reopened node starts again here: its gate wants a merge newer than this
      await this.transitionBusiness(node, state, this.spec.work.transitions?.onDispatch);
      await this.enterStep(node, state, this.spec.pipeline.entry);
      return;
    }

    const step = this.steps.get(state.stepId);
    if (!step) throw new Error(`node ${node.key}: unknown step "${state.stepId}"`);

    switch (step.kind) {
      case "agent":
        if (step.parallelWith?.length) {
          await this.advanceGroup(node, state, step);
          return;
        }
        await this.advanceAgent(node, state, step);
        return;
      case "check":
        await this.advanceCheck(node, state, step);
        return;
      case "human":
        await this.advanceHuman(node, state, step, states);
        return;
      case "judge":
        await this.advanceJudge(node, state, step);
        return;
    }
  }

  /**
   * The typed tier (L2): dispatch a read-only task under the judge role with
   * the rubric files in its reading list, then read the `verdict` artifact as
   * a typed JudgeVerdict and record it. Advisory by construction: whatever the
   * scores, whatever the task did (failed, blocked, no artifact, bad JSON),
   * the node takes `on.done`. The verdict is evidence for the human at the
   * gate, not an input to any agent step: reviewers and critics still work
   * from primary sources only.
   */
  private async advanceJudge(
    node: WorkNode,
    state: NodePipelineState,
    step: JudgeStepSpec,
  ): Promise<void> {
    const role = this.spec.roles[step.role];
    if (!role) throw new Error(`spec: role "${step.role}" has no binding`);
    const adapter = this.adapter(role.adapter);

    if (!state.activeTask) {
      const limits = await this.dispatchLimits(node, state, 1);
      if (!limits) return;
      const ws = await adapter.provisionWorkspace(node.key, {
        ...(state.refs["branch"] ? { branch: state.refs["branch"] } : {}),
        ...(state.refs["base"] ? { base: state.refs["base"] } : {}),
      });
      const context: NodeContext = await this.deps.provider.nodeContext(this.providerConfig, node);
      context.briefRefs = [...this.specBriefs(), ...context.briefRefs, ...step.rubricRefs];
      this.humanNote(state, context);
      await this.reviewBase(adapter, ws, state, context);
      context.facts["rubrics"] = step.rubrics.join(",");
      const request: TaskRequest = {
        idempotencyKey: this.taskKey(node, state, step.id),
        role: step.role,
        ...(role.model ? { model: role.model } : {}),
        contractRef: step.contractRef,
        context,
        workspace: ws,
        readOnly: true,
        produces: ["verdict"],
        ...(Object.keys(limits).length ? { limits } : {}),
      };
      const filed = await this.recordCase(adapter, ws, node, state, step.id, request);
      state.activeTask = await adapter.createTask(request);
      this.watchDeadline(state, adapter, state.activeTask, limits);
      await this.deps.ledger.append({ kind: "dispatched", nodeKey: node.key, stepId: step.id, task: state.activeTask, ...this.runFacts(node, state, step.id, step.role, true), ...filed });
      this.log(`${node.key}: dispatched ${step.id} (${step.role}, rubrics ${step.rubrics.join(", ")}) round ${state.round}`);
      return;
    }

    const status = await this.pollTask(state, step.id, adapter, state.activeTask);
    if (status.state !== "exited") return;
    const result = status.result;
    const judgeTask = state.activeTask;
    delete state.activeTask;
    for (const k of ["usd", "tokens", "wallClockMs"] as const) {
      const v = result.spend[k];
      if (v) state.spend[k] = (state.spend[k] ?? 0) + v;
    }
    await this.deps.ledger.append({ kind: "exited", nodeKey: node.key, stepId: step.id, exit: result.exit, artifacts: result.artifacts, ...this.exitFacts(node, state, step.id, judgeTask, result, result.exit) });

    let verdict: JudgeVerdict | null = null;
    let detail: string;
    const artifact = result.artifacts.find((a) => a.kind === "verdict");
    if (result.exit !== "done") {
      detail = `judge task exited ${result.exit}${result.violations?.length ? ` (${result.violations.join("; ")})` : ""}: no verdict`;
    } else if (!artifact) {
      detail = "judge task wrote no verdict artifact: no verdict";
    } else {
      const { readFile } = await import("node:fs/promises");
      const text = await readFile(artifact.ref, "utf8").catch(() => "");
      verdict = parseJudgeVerdict(text);
      if (verdict) {
        const n = verdict.criteria.length;
        const met = verdict.criteria.filter((c) => c.score >= 0.5).length;
        const mean = n ? verdict.criteria.reduce((a, c) => a + c.score, 0) / n : 0;
        detail = `${verdict.rubric}: ${met}/${n} criteria met, mean ${mean.toFixed(2)}${verdict.summary ? `: ${verdict.summary}` : ""}`;
        state.refs[`verdict:${step.id}`] = artifact.ref;
      } else {
        detail = `verdict artifact is not a JudgeVerdict (${artifact.ref}): no verdict`;
      }
    }
    await this.deps.ledger.append({ kind: "judged", nodeKey: node.key, stepId: step.id, rubrics: step.rubrics, verdict, detail });
    this.log(`${node.key}: judged ${step.id}: ${detail}`);
    await this.route(node, state, step.id, step.on["done"] ?? "node-done");
  }

  private async advanceAgent(
    node: WorkNode,
    state: NodePipelineState,
    step: AgentStepSpec,
  ): Promise<void> {
    const role = this.spec.roles[step.role];
    if (!role) throw new Error(`spec: role "${step.role}" has no binding`);
    const adapter = this.adapter(role.adapter);

    if (!state.activeTask) {
      const limits = await this.dispatchLimits(node, state, 1);
      if (!limits) return; // budget guard fired before any spend
      const ws = await adapter.provisionWorkspace(node.key, {
        ...(state.refs["branch"] ? { branch: state.refs["branch"] } : {}),
        ...(state.refs["base"] ? { base: state.refs["base"] } : {}),
      });
      const context: NodeContext = await this.deps.provider.nodeContext(
        this.providerConfig,
        node,
      );
      context.briefRefs = [...this.specBriefs(), ...context.briefRefs];
      // Loop feedback (the loop's "feedback returns specific failure info"):
      // a prior check failure rides into the retry as a named fact.
      // A recorded failure is the verdict on the previous attempt whatever the
      // round number says (a reopened node restarts at round 0 WITH its history).
      const lastFail = state.refs["lastCheckFailure"];
      if (lastFail) context.facts["lastValidateFailure"] = lastFail;
      this.humanNote(state, context);
      await this.priorFindings(state, step, context);
      // Work sent back because an earlier engagement changed is redone on that engagement's new result.
      if (step.readOnly) await this.reviewBase(adapter, ws, state, context);
      const { pinned, tip } = lastFail?.includes(UPSTREAM_CHANGED) ? await this.pinBase(adapter, ws, state) : {};
      if (lastFail && pinned && tip && pinned !== tip) {
        const base = state.refs["base"] ?? "main";
        context.facts["lastValidateFailure"] =
          `${lastFail}\nThe base branch ${base} has moved since this work started (from ${pinned.slice(0, 12)} to ${tip.slice(0, 12)}). ` +
          `Merge ${base} into your branch first, then redo the work on top of it.`;
      }
      this.decisionBrief(step, context);
      this.findingBrief(step, context);
      const inputs = await this.decisionInputs(node, state, step.id, adapter, context);
      const request: TaskRequest = {
        idempotencyKey: this.taskKey(node, state, step.id),
        role: step.role,
        ...(role.model ? { model: role.model } : {}),
        contractRef: step.contractRef,
        context,
        ...(inputs ? { inputs } : {}),
        workspace: ws,
        ...(step.readOnly ? { readOnly: true } : {}),
        produces: step.produces,
        ...(Object.keys(limits).length ? { limits } : {}),
      };
      const filed = await this.recordCase(adapter, ws, node, state, step.id, request);
      state.activeTask = await adapter.createTask(request);
      this.watchDeadline(state, adapter, state.activeTask, limits);
      await this.deps.ledger.append({
        kind: "dispatched",
        nodeKey: node.key,
        stepId: step.id,
        task: state.activeTask,
        ...(inputs ? { inputs } : {}),
        ...this.runFacts(node, state, step.id, step.role, !!step.readOnly),
        ...filed,
      });
      this.log(`${node.key}: dispatched ${step.id} (${step.role}) round ${state.round}`);
      return;
    }

    const status = await this.pollTask(state, step.id, adapter, state.activeTask);
    if (status.state !== "exited") return;

    const result = status.result;
    const endedTask = state.activeTask;
    delete state.activeTask;
    for (const k of ["usd", "tokens", "wallClockMs"] as const) {
      const v = result.spend[k];
      if (v) state.spend[k] = (state.spend[k] ?? 0) + v;
    }

    // Declared-artifact enforcement (L5): missing artifact = failed exit.
    let exit: ExitKind = result.exit;
    const missing = step.produces.filter(
      (kind) => !result.artifacts.some((a) => a.kind === kind),
    );
    if (exit !== "failed" && missing.length > 0) {
      exit = "failed";
      this.log(`${node.key}: ${step.id} exit demoted to failed, missing artifacts: ${missing.join(", ")}`);
    }
    // Adapter guarantee violations (workspace escape, limit hit): failed, and
    // the named violation rides into the retry as loop feedback.
    if (result.violations?.length) {
      exit = "failed";
      state.refs["lastCheckFailure"] = this.violationFeedback(step.id, result.violations);
      this.log(`${node.key}: ${step.id} violated guarantees: ${result.violations.join("; ")}`);
    }

    // Decisions the step recorded. An unreadable decision artifact is a
    // broken exit contract, the same as a missing one.
    const harvest = exit === "failed" ? null : await this.harvestDecisions(node, state, step, result.artifacts);
    if (harvest && "failure" in harvest) {
      exit = "failed";
      state.refs["lastCheckFailure"] = harvest.failure;
      this.log(`${node.key}: ${step.id} exit demoted to failed: ${harvest.failure}`);
    }

    // What the step found is what the next step has to answer: a single step
    // that exits `failed` hands its findings on, as a member of a group does.
    const found = await this.keepFindings(state, step, result.artifacts);
    if (exit === "failed" && found) {
      const own = result.violations?.length || (harvest && "failure" in harvest) ? state.refs["lastCheckFailure"] : undefined;
      state.refs["lastCheckFailure"] = own ? `${own}\n\n${found}` : found;
    }

    // Harvest refs: a `pr` artifact's first line is the PR URL/branch ref.
    const pr = result.artifacts.find((a) => a.kind === "pr");
    if (pr) {
      const { readFile } = await import("node:fs/promises");
      const firstLine = (await readFile(pr.ref, "utf8")).split("\n")[0]?.trim();
      if (firstLine) state.refs["pr"] = firstLine;
    }

    await this.deps.ledger.append({
      kind: "exited",
      nodeKey: node.key,
      stepId: step.id,
      exit,
      artifacts: result.artifacts,
      ...this.exitFacts(node, state, step.id, endedTask, result, exit),
    });
    this.log(`${node.key}: ${step.id} exited ${exit} (${result.artifacts.length} artifact(s))`);
    if (harvest && "records" in harvest) await this.recordDecisions(node, step, harvest);

    // No post-exit budget guard: the budget is checked at dispatch (see
    // dispatchLimits) and enforced per task by the adapter. A finished task
    // routes on its exit; the next dispatch is where exhaustion bites.
    const target = step.on[exit];
    if (!target) {
      await this.escalate(node, state, `step ${step.id} exit "${exit}" has no route`);
      return;
    }
    await this.route(node, state, step.id, target);
  }

  /**
   * Parallel group (reviewer ‖ critic): dispatch every member concurrently,
   * join when all have exited, aggregate (any failed → failed; any blocked →
   * blocked; else done), and route once via the shared `on` map. On a failed
   * join, the failing members' findings artifacts ride into the retry as
   * loop feedback.
   */
  private async advanceGroup(
    node: WorkNode,
    state: NodePipelineState,
    step: AgentStepSpec,
  ): Promise<void> {
    const members = this.group(step.id);
    state.groupTasks ??= {};

    // Dispatch any member without a task. The remaining node budget is
    // split evenly across the members dispatched in this pass.
    const undispatched = members.filter((m) => !state.groupTasks?.[m.id]);
    let limits: TaskRequest["limits"] = {};
    if (undispatched.length) {
      const l = await this.dispatchLimits(node, state, undispatched.length);
      if (!l) return; // budget guard fired before any spend
      limits = l;
    }
    for (const m of members) {
      if (state.groupTasks[m.id]) continue;
      const role = this.spec.roles[m.role];
      if (!role) throw new Error(`spec: role "${m.role}" has no binding`);
      const adapter = this.adapter(role.adapter);
      const ws = await adapter.provisionWorkspace(node.key, {
        ...(state.refs["branch"] ? { branch: state.refs["branch"] } : {}),
        ...(state.refs["base"] ? { base: state.refs["base"] } : {}),
      });
      const context = await this.deps.provider.nodeContext(this.providerConfig, node);
      context.briefRefs = [...this.specBriefs(), ...context.briefRefs];
      this.humanNote(state, context);
      await this.priorFindings(state, m, context);
      if (m.readOnly) await this.reviewBase(adapter, ws, state, context);
      this.decisionBrief(m, context);
      this.findingBrief(m, context);
      const inputs = await this.decisionInputs(node, state, m.id, adapter, context);
      const request: TaskRequest = {
        idempotencyKey: this.taskKey(node, state, m.id),
        role: m.role,
        ...(role.model ? { model: role.model } : {}),
        contractRef: m.contractRef,
        context,
        ...(inputs ? { inputs } : {}),
        workspace: ws,
        ...(m.readOnly ? { readOnly: true } : {}),
        produces: m.produces,
        ...(limits && Object.keys(limits).length ? { limits } : {}),
      };
      const filed = await this.recordCase(adapter, ws, node, state, m.id, request);
      const ref = await adapter.createTask(request);
      state.groupTasks[m.id] = { ref };
      this.watchDeadline(state, adapter, ref, limits);
      await this.deps.ledger.append({ kind: "dispatched", nodeKey: node.key, stepId: m.id, task: ref, ...(inputs ? { inputs } : {}), ...this.runFacts(node, state, m.id, m.role, !!m.readOnly), ...filed });
      this.log(`${node.key}: dispatched ${m.id} (${m.role}) ‖ group of ${members.length}`);
    }

    // Poll; collect exits. Members exit on different ticks, so what a failing
    // member hands on is kept with its entry until the group joins.
    let allExited = true;
    for (const m of members) {
      const entry = state.groupTasks[m.id];
      if (!entry) { allExited = false; continue; }
      if (entry.exit) continue;
      const role = this.spec.roles[m.role];
      if (!role) throw new Error(`spec: role "${m.role}" has no binding`);
      const status = await this.pollTask(state, m.id, this.adapter(role.adapter), entry.ref);
      if (status.state !== "exited") { allExited = false; continue; }
      const result = status.result;
      for (const k of ["usd", "tokens", "wallClockMs"] as const) {
        const v = result.spend[k];
        if (v) state.spend[k] = (state.spend[k] ?? 0) + v;
      }
      let exit: ExitKind = result.exit;
      const failureFeedback: string[] = [];
      const missing = m.produces.filter((kind) => !result.artifacts.some((a) => a.kind === kind));
      if (exit !== "failed" && missing.length > 0) exit = "failed";
      if (result.violations?.length) {
        exit = "failed";
        failureFeedback.push(this.violationFeedback(m.id, result.violations));
        this.log(`${node.key}: ${m.id} violated guarantees: ${result.violations.join("; ")}`);
      }
      const harvest = exit === "failed" ? null : await this.harvestDecisions(node, state, m, result.artifacts);
      if (harvest && "failure" in harvest) {
        exit = "failed";
        failureFeedback.push(harvest.failure);
      }
      entry.exit = exit;
      await this.deps.ledger.append({
        kind: "exited", nodeKey: node.key, stepId: m.id, exit, artifacts: result.artifacts,
        ...this.exitFacts(node, state, m.id, entry.ref, result, exit),
      });
      this.log(`${node.key}: ${m.id} exited ${exit} (group member)`);
      if (harvest && "records" in harvest) await this.recordDecisions(node, m, harvest);
      const found = await this.keepFindings(state, m, result.artifacts);
      if (exit === "failed") {
        if (found) failureFeedback.push(found);
        if (failureFeedback.length) entry.feedback = failureFeedback.join("\n\n");
      }
    }
    if (!allExited) return;
    const failureFeedback = members.flatMap((m) => state.groupTasks?.[m.id]?.feedback ?? []);

    const exits = members.map((m) => state.groupTasks?.[m.id]?.exit);
    const groupExit: ExitKind = exits.includes("failed")
      ? "failed"
      : exits.includes("blocked")
        ? "blocked"
        : "done";
    if (groupExit === "failed" && failureFeedback.length) {
      state.refs["lastCheckFailure"] = failureFeedback.join("\n\n");
    }
    delete state.groupTasks;

    const target = step.on[groupExit];
    if (!target) {
      await this.escalate(node, state, `group ${step.id} exit "${groupExit}" has no route`);
      return;
    }
    this.log(`${node.key}: group ${members.map((m) => m.id).join("‖")} joined → ${groupExit}`);
    await this.route(node, state, step.id, target);
  }

  /**
   * Check steps run ASYNCHRONOUSLY: a check is started on one tick and
   * collected on a later one, so a 10-minute test suite never freezes the
   * loop for every other node (scale-benchmark finding, 2026-10-31). The
   * running check lives in memory only — checks are deterministic and
   * idempotent, so a controller that dies mid-check simply re-runs it on
   * resume; nothing about it needs the ledger.
   */
  private readonly checks = new Map<string, { done: boolean; result?: CheckOutcome; ms?: number }>();

  private async advanceCheck(
    node: WorkNode,
    state: NodePipelineState,
    step: CheckStepSpec,
  ): Promise<void> {
    const key = `${node.key}/${step.id}/r${state.round}`;
    let running = this.checks.get(key);
    if (!running) {
      const slot: { done: boolean; result?: CheckOutcome; ms?: number } = { done: false };
      this.checks.set(key, slot);
      // Timed where the commands end, not on the tick that notices: a poll interval is not part of the check.
      const started = Date.now();
      void this.runCheck(node, state, step).then(
        (result) => { slot.result = result; slot.ms = Date.now() - started; slot.done = true; },
        (err) => {
          slot.result = { pass: false, details: [`check runner error: ${(err as Error).message}`] };
          slot.ms = Date.now() - started;
          slot.done = true;
        },
      );
      this.log(`${node.key}: check ${step.id} started (${step.run.length} command(s))`);
      return;
    }
    if (!running.done || !running.result) return; // still running
    this.checks.delete(key);
    const { pass, details, lastFailure, baseRevision, escalate, flakes, measures } = running.result;
    if (lastFailure) state.refs["lastCheckFailure"] = lastFailure;
    if (baseRevision) state.refs["baseRevision"] = baseRevision;
    // Recorded whatever the check's verdict: a command that flaked and passed stays a fact when a later command fails.
    for (const f of flakes ?? []) await this.deps.ledger.append({ kind: "flaked", nodeKey: node.key, stepId: step.id, ...f });
    await this.deps.ledger.append({
      kind: "check",
      nodeKey: node.key,
      stepId: step.id,
      pass,
      detail: details.join(" | "),
      ...(running.ms !== undefined ? { ms: running.ms } : {}),
      ...(measures ? { measures } : {}),
    });
    this.log(`${node.key}: check ${step.id} ${pass ? "PASS" : "FAIL"}`);
    // Run again at a gate after the base was brought in: a pass goes to the next check, then back to the gate.
    const recheck = state.recheck?.steps[0] === step.id ? state.recheck : undefined;
    delete state.recheck;
    if (escalate) {
      // The command said the failure is not the work's: no route, no round, no agent task.
      await this.escalate(node, state, `check ${step.id}: ${escalate}`);
      return;
    }
    if (recheck && pass) {
      const rest = recheck.steps.slice(1);
      if (rest.length) state.recheck = { steps: rest, gate: recheck.gate };
      else this.log(`${node.key}: still passes with its base brought in; back to ${recheck.gate}`);
      await this.enterStep(node, state, rest[0] ?? recheck.gate);
      return;
    }
    const target = step.on[pass ? "done" : "failed"];
    if (!target) {
      await this.escalate(node, state, `check ${step.id} ${pass ? "done" : "failed"} has no route`);
      return;
    }
    await this.route(node, state, step.id, target);
  }

  /** Adapter-located, controller-judged: run the commands in the node's workspace. */
  private async runCheck(
    node: WorkNode,
    state: NodePipelineState,
    step: CheckStepSpec,
  ): Promise<CheckOutcome> {
    const adapter = this.workAdapter();
    const ws = await adapter.provisionWorkspace(node.key, {
      ...(state.refs["branch"] ? { branch: state.refs["branch"] } : {}),
      ...(state.refs["base"] ? { base: state.refs["base"] } : {}),
    });
    const details: string[] = [];
    const flakes: NonNullable<CheckOutcome["flakes"]> = [];
    const measures: Record<string, number> = {};
    const seen = () => ({ ...(flakes.length ? { flakes } : {}), ...(Object.keys(measures).length ? { measures } : {}) });
    // Resolved only when a command asks for it: a check that does not compare against the base costs nothing extra.
    const usesBase = step.run.some((argv) => argv.some((a) => a.includes("{base}")));
    const pinned = usesBase ? (await this.pinBase(adapter, ws, state)).pinned : undefined;
    const baseArg = pinned ?? state.refs["base"] ?? "main";
    const pin = pinned ? { baseRevision: pinned } : {};
    for (const argv of step.run) {
      if (argv.some((a) => a.includes("{signedBy}")) && !state.refs["signedBy"]) {
        return { pass: false, details: ["no sign-off recorded"], lastFailure: `${argv.join(" ")} needs the name of the person who signed off, and no sign-off gate has been cleared for this node.`, ...pin };
      }
      const cmd = argv.map((a) => a.replaceAll("{key}", node.key).replaceAll("{base}", baseArg).replaceAll("{signedBy}", state.refs["signedBy"] ?? ""));
      // The tests the last attempt failed on, when that attempt was put down to chance and run again.
      let suspect: { tests: string[]; evidence?: string } | undefined;
      for (let attempt = 0; ; attempt++) {
        const started = Date.now();
        const res = await adapter.exec(ws, cmd);
        details.push(`${cmd.join(" ")} -> ${res.exitCode} (${Math.round((Date.now() - started) / 1000)}s)`);
        // Kept whatever the exit: a check that fails on a threshold still says what it measured.
        for (const [name, value] of Object.entries(measuresIn(res.stdout))) {
          if (name in measures || Object.keys(measures).length < MAX_MEASURES) measures[name] = value;
        }
        if (res.exitCode === 0) {
          // Failed, nothing changed, passed: that is what a flaky test is. A re-run that fails again proves nothing.
          if (suspect) flakes.push({ command: cmd.join(" "), tests: suspect.tests, ...(suspect.evidence ? { evidence: suspect.evidence } : {}) });
          break;
        }
        suspect = undefined;
        const raw = `${res.stdout}\n${res.stderr}`;
        if (step.escalateOn?.includes(res.exitCode)) {
          const ref = await this.persistCheckOutput(adapter, node, state, step, cmd, res.exitCode, raw);
          const said = failureExcerpt(raw).split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" / ");
          if (said) details.push(said);
          if (ref) details.push(`full output: ${ref}`);
          return {
            pass: false,
            details,
            escalate: `${cmd.join(" ")} exited ${res.exitCode}, which this step reads as not the work's to fix${said ? `: ${said}` : ""}${ref ? ` (full output: ${ref})` : ""}. Fix the cause, then \`percheron retry\`.`,
            ...pin,
            ...seen(),
          };
        }
        // Name the failing tests even when the runner's output does not
        // (gradle --quiet): the JUnit XML it wrote still does. Same for the
        // lint report ktlint points at instead of printing.
        const junit = await this.junitFailures(adapter, ws, raw);
        const lint = await this.lintFailures(adapter, ws, raw);
        const named = [...junit, ...lint];
        // The flake rule: every failing test outside this node's diff, and
        // the spec allows a re-run → run it again before spending a round.
        if (attempt < (step.retryUnrelated ?? 0) && lint.length === 0) {
          const changed = await this.changedFiles(adapter, ws, state);
          if (failuresUnrelatedToDiff(junit, changed)) {
            const note = `${junit.length} failing test(s) outside this node's diff: ${junit.map((l) => l.split(":")[0]!.replace(/^FAILED\s+/, "")).join(", ")}`;
            details.push(`${note}; re-running (${attempt + 1}/${step.retryUnrelated})`);
            this.log(`${node.key}: check ${step.id} failed on ${note}; re-running (${attempt + 1}/${step.retryUnrelated})`);
            const filed = await this.persistCheckOutput(adapter, node, state, step, cmd, res.exitCode, raw, `-try${attempt + 1}`);
            suspect = { tests: junit.map((l) => l.split(":")[0]!.replace(/^FAILED\s+/, "")), ...(filed ? { evidence: filed } : {}) };
            continue;
          }
        }
        const excerpt = [...named, ...(named.length ? [""] : []), failureExcerpt(raw)].join("\n");
        // The excerpt is the feedback; the full output is evidence.
        const ref = await this.persistCheckOutput(adapter, node, state, step, cmd, res.exitCode, raw);
        details.push(excerpt.split("\n")[0] ?? "");
        if (ref) details.push(`full output: ${ref}`);
        return {
          pass: false,
          details,
          lastFailure: `${cmd.join(" ")} exited ${res.exitCode}:\n${excerpt}${ref ? `\n\nfull output: ${ref}` : ""}`,
          ...pin,
          ...seen(),
        };
      }
    }
    return { pass: true, details, ...pin, ...seen() };
  }

  private async lintFailures(adapter: Adapter, ws: WorkspaceRef, output: string): Promise<string[]> {
    const lines: string[] = [];
    for (const file of ktlintReportFiles(output).slice(0, 10)) {
      const txt = await adapter.exec(ws, ["cat", file]).catch(() => null);
      if (!txt || txt.exitCode !== 0) continue;
      lines.push(...ktlintReportLines(txt.stdout));
      if (lines.length >= 40) return lines.slice(0, 40);
    }
    return lines;
  }

  /**
   * The commit this node's work rests on: where its branch left its base. A
   * branch name moves when the base is worked on again; this does not, until
   * the node merges the base in. Recorded in `refs.baseRevision` and given to
   * check commands as `{node.base}`. The first
   * feature run failed two checks for nothing the nodes did: the checks
   * compared against a branch that had moved under them. `tip` is where the
   * base branch stands now.
   */
  /**
   * The node's base as a name git knows in this workspace. A sandbox's clone
   * has a local branch only for the repository's default branch; any other
   * base is there as `origin/<base>` alone, and asking git for the bare name
   * fails. The bare name is tried first, so a worktree beside a local base
   * still reads the local one.
   */
  private async baseRef(adapter: Adapter, ws: WorkspaceRef, state: NodePipelineState): Promise<string> {
    const base = state.refs["base"] ?? "main";
    if (base.startsWith("origin/")) return base;
    const known = async (ref: string) => {
      const res = await adapter.exec(ws, ["git", "rev-parse", "--quiet", "--verify", `${ref}^{commit}`]).catch(() => null);
      return !!res && res.exitCode === 0;
    };
    if (await known(base)) return base;
    return (await known(`origin/${base}`)) ? `origin/${base}` : base;
  }

  private async pinBase(adapter: Adapter, ws: WorkspaceRef, state: NodePipelineState): Promise<{ pinned?: string; tip?: string }> {
    const base = await this.baseRef(adapter, ws, state);
    const sha = async (argv: string[]) => {
      const res = await adapter.exec(ws, argv).catch(() => null);
      const out = res && res.exitCode === 0 ? res.stdout.trim() : "";
      return /^[0-9a-f]{7,64}$/.test(out) ? out : undefined;
    };
    const pinned = await sha(["git", "merge-base", "HEAD", base]);
    const tip = await sha(["git", "rev-parse", base]);
    if (pinned) state.refs["baseRevision"] = pinned;
    return { ...(pinned ? { pinned } : {}), ...(tip ? { tip } : {}) };
  }

  /** Files the node changed against its base, working tree included; empty when git cannot say. */
  private async changedFiles(adapter: Adapter, ws: WorkspaceRef, state: NodePipelineState): Promise<string[]> {
    // Against where the branch left its base, not where the base is now: a base that moved is not this node's change.
    const base = await this.baseRef(adapter, ws, state);
    const res = await adapter.exec(ws, ["git", "diff", "--name-only", "--merge-base", base]).catch(() => null);
    if (!res || res.exitCode !== 0) return [];
    return res.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  }

  private async junitFailures(adapter: Adapter, ws: WorkspaceRef, output: string): Promise<string[]> {
    const lines: string[] = [];
    for (const dir of testResultDirs(output)) {
      const found = await adapter.exec(ws, ["grep", "-rlE", "<(failure|error)[ >/]", dir]).catch(() => null);
      if (!found || found.exitCode !== 0) continue; // no such dir, or nothing failed there
      for (const file of found.stdout.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 20)) {
        const xml = await adapter.exec(ws, ["cat", file]).catch(() => null);
        if (!xml || xml.exitCode !== 0) continue;
        lines.push(...junitFailureLines(xml.stdout));
        if (lines.length >= 40) return lines.slice(0, 40);
      }
    }
    return lines;
  }

  private async persistCheckOutput(
    adapter: Adapter,
    node: WorkNode,
    state: NodePipelineState,
    step: CheckStepSpec,
    cmd: string[],
    exitCode: number,
    raw: string,
    suffix = "",
  ): Promise<string | undefined> {
    if (!adapter.recordEvidence) return undefined;
    const name = `${step.id}-g${state.generation ?? 0}r${state.round}${suffix}.log`;
    try {
      return await adapter.recordEvidence(node.key, name, `$ ${cmd.join(" ")}\nexit ${exitCode}\n\n${raw}`);
    } catch (err) {
      this.log(`${node.key}: could not persist ${step.id} output: ${(err as Error).message}`);
      return undefined;
    }
  }

  /** True while any node has a live agent task or a running check. */
  private checksRunning(): boolean {
    for (const c of this.checks.values()) if (!c.done) return true;
    return false;
  }

  private async advanceHuman(
    node: WorkNode,
    state: NodePipelineState,
    step: HumanStepSpec,
    states: Map<string, NodePipelineState>,
  ): Promise<void> {
    const signOff = step.acceptance.observer === SIGN_OFF;
    const builtIn = isBuiltInGate(step.acceptance.observer);
    if (!state.parked) {
      // A gate that waits for a merged pull request, and none exists yet: ask the adapter that pushed the branch to open it.
      if (step.acceptance.observer === "pr-merged" && step.acceptance.candidateRef === "pr" && !state.refs["pr"]) {
        const adapter = this.anyAdapter();
        const branch = state.refs["branch"];
        if (adapter.openPullRequest && branch) {
          try {
            state.refs["pr"] = await adapter.openPullRequest(node.key, {
              branch,
              base: state.refs["base"] ?? "main",
              title: node.title ?? node.key,
              body: `${step.gate.summary}\n\nOpened by percheron for node \`${node.key}\` of engagement \`${this.spec.name}\` when it reached the gate \`${step.id}\`. Merging this pull request clears the gate.`,
            });
            const url = state.refs["pr"]!;
            const forge = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/.exec(url);
            await this.deps.ledger.append({
              kind: "pr-opened", nodeKey: node.key, stepId: step.id, url,
              ...(forge ? { pullRequest: { kind: "pullRequest" as const, id: `github/${forge[1]}/${forge[2]}/pull/${forge[3]}` } } : {}),
            });
            this.log(`${node.key}: opened ${url}`);
          } catch (err) {
            await this.escalate(node, state, `gate ${step.id}: could not open the pull request for ${branch}: ${(err as Error).message}. Fix the cause, then \`percheron retry\`.`);
            return;
          }
        }
      }
      state.parked = { gateStepId: step.id, since: new Date().toISOString() };
      await this.deps.ledger.append({ kind: "gate-parked", nodeKey: node.key, stepId: step.id });
      // The business transitions describe the delivery gate (em: awaiting-merge); a sign-off is not that.
      if (!builtIn) await this.transitionBusiness(node, state, this.spec.work.transitions?.onGateParked);
      this.log(`${node.key}: parked at ${step.id}: ${step.gate.summary}${signOff ? " (clear it with `percheron accept`)" : step.acceptance.observer === DECISIONS_RULED ? " (clears when every decision this node made has a ruling)" : ""}`);
      await this.announce("gate-parked", node, {
        step: step.id,
        reason: step.gate.summary,
        ...(state.refs["pr"] ? { pullRequest: state.refs["pr"] } : {}),
        ...(signOff ? { next: "Clear it with `percheron accept`, or send it back with `percheron reject`." }
          : step.acceptance.observer === DECISIONS_RULED ? { next: "It clears when every decision this node made has a ruling: `percheron decisions`." }
          : {}),
      });
      return;
    }
    if (signOff) return void (await this.baseMoved(node, state, step, states)); // only `acceptGates` clears it
    if (step.acceptance.observer === DECISIONS_RULED) {
      // The fact is on the ledger: every decision this node made that still stands has a ruling.
      const mine = [...foldDecisions((await this.deps.ledger.load()).events).values()].filter((st) => st.originNode === node.key && st.status !== "superseded");
      const unruled = mine.filter((st) => st.rulings.length === 0);
      if (unruled.length) return void (await this.baseMoved(node, state, step, states)); // stay parked; `percheron decisions` lists them
      delete state.parked;
      await this.deps.ledger.append({
        kind: "gate-cleared",
        nodeKey: node.key,
        stepId: step.id,
        evidence: [{ kind: "report", ref: `ledger:${this.spec.name}/${node.key}`, summary: `${mine.length} decision(s), all ruled` }],
      });
      this.log(`${node.key}: gate ${step.id} cleared: ${mine.length} decision(s), all ruled`);
      await this.route(node, state, step.id, step.on["done"] ?? "node-done");
      return;
    }
    const observer = this.deps.observers[step.acceptance.observer];
    if (!observer) throw new Error(`spec: observer "${step.acceptance.observer}" not registered`);
    const candidate = state.refs[step.acceptance.candidateRef];
    if (!candidate) return; // nothing to observe yet
    const check = await observer.check(this.acceptanceOf(step, state, candidate));
    if (!check.satisfied && check.refused && step.acceptance.failedOn) {
      // The forge said no, and this gate's spec lets it: the `failed` route, as when a person refuses,
      // but nobody acted. What refused it is remembered, so the same fact does not send the node back twice.
      const refused = check.refused;
      delete state.parked;
      state.refs[GATE_FACTS_ACTED] = [...new Set([...(state.refs[GATE_FACTS_ACTED] ?? "").split("\n").filter(Boolean), ...refused.facts])].join("\n");
      state.refs["lastCheckFailure"] = refused.feedback;
      await this.deps.ledger.append({ kind: "gate-rejected", nodeKey: node.key, stepId: step.id, summary: refused.summary, by: this.self(), evidence: refused.evidence });
      this.log(`${node.key}: gate ${step.id} refused by observed fact: ${refused.summary}`);
      await this.route(node, state, step.id, step.on["failed"] ?? "escalate");
      return;
    }
    if (!check.satisfied) return void (await this.baseMoved(node, state, step, states)); // stay parked
    delete state.parked;
    await this.deps.ledger.append({
      kind: "gate-cleared",
      nodeKey: node.key,
      stepId: step.id,
      evidence: check.evidence,
    });
    await this.transitionBusiness(node, state, this.spec.work.transitions?.onGateCleared);
    this.log(`${node.key}: gate ${step.id} cleared by observed fact`);
    await this.route(node, state, step.id, step.on["done"] ?? "node-done");
  }

  /**
   * A gate with `whenBaseMoves`, for a node that stays parked: bring the base
   * into the node's branch, and if that changed the branch, run its checks
   * again before the gate stands. Asked once on parking and once each time
   * another node of the engagement finishes, which is when the base of a
   * build moves; every parked branch was cut from the base as it was at
   * dispatch, so without this two nodes that each pass alone meet for the
   * first time at merge (a helper declared twice; a test that assumed its
   * slice was alone on a shared route).
   *
   * It is the harness's doing, not the agent's: a new generation, so it spends
   * no round and no hop of the work's own. A merge that conflicts goes to the
   * `conflicts` route with the files named, at most `maxRounds` times running.
   */
  private async baseMoved(node: WorkNode, state: NodePipelineState, step: HumanStepSpec, states: Map<string, NodePipelineState>): Promise<void> {
    const cfg = step.whenBaseMoves;
    if (!cfg || !state.parked || !this.baseDue(state, states)) return;
    state.parked.doneSeen = this.doneCount(states);
    let based: Awaited<ReturnType<Controller["updateBase"]>>;
    try {
      based = await this.updateBase(node, state);
      this.baseTrouble.delete(node.key);
    } catch (err) {
      const why = (err as Error).message.replace(/^reopen: /, "");
      if (this.baseTrouble.get(node.key) !== why) this.log(`${node.key}: parked at ${step.id}, and its base could not be brought in: ${why}`);
      this.baseTrouble.set(node.key, why);
      return;
    }
    if (based.merged && based.from === based.to) {
      delete state.refs["baseConflicts"];
      return; // the base is already in the branch
    }
    await this.recordBase(node.key, based);
    if (based.merged) {
      delete state.refs["baseConflicts"];
      this.newGeneration(state);
      state.stepId = cfg.recheck[0]!;
      state.recheck = { steps: cfg.recheck, gate: step.id };
      state.waiting = true;
      await this.deps.ledger.append({ kind: "reopened", nodeKey: node.key, summary: `the base ${based.base} moved and was merged into the branch (${based.from.slice(0, 12)} -> ${based.to.slice(0, 12)}); checks run again before ${step.id}`, stepId: state.stepId, by: this.self() });
      this.log(`${node.key}: base ${based.base} merged into the branch at ${step.id}; running ${cfg.recheck.join(", ")} again`);
      return;
    }
    const files = based.conflicts?.join(", ") || "(files not named)";
    const times = Number(state.refs["baseConflicts"] ?? 0) + 1;
    const target = cfg.conflicts ?? "escalate";
    if (target === "escalate" || target === "node-done" || times > this.spec.pipeline.guards.maxRounds) {
      delete state.parked;
      delete state.refs["baseConflicts"];
      state.refs["lastCheckFailure"] = this.conflictNote(based);
      await this.escalate(node, state, `gate ${step.id}: the base ${based.base} has moved and no longer merges into the branch (conflicts in ${files})${times > this.spec.pipeline.guards.maxRounds ? `, after ${times - 1} attempt(s) to resolve it` : ""}. Merge it by hand in the node's workspace, then \`percheron retry\``);
      return;
    }
    this.newGeneration(state);
    state.refs["baseConflicts"] = String(times);
    state.refs["lastCheckFailure"] = this.conflictNote(based);
    state.stepId = target;
    state.waiting = true;
    await this.deps.ledger.append({ kind: "reopened", nodeKey: node.key, summary: `the base ${based.base} moved and conflicts with the branch in ${files}`, stepId: target, by: this.self() });
    await this.transitionBusiness(node, state, this.spec.work.transitions?.onDispatch);
    this.log(`${node.key}: base ${based.base} conflicts with the branch (${files}); sent to ${target} to resolve it`);
  }

  private doneCount(states: Map<string, NodePipelineState>): number {
    let done = 0;
    for (const s of states.values()) if (s.terminal === "done") done += 1;
    return done;
  }

  /** Is it time for a parked node to ask whether its base moved? On parking, and whenever another node has finished since it last asked. */
  private baseDue(state: NodePipelineState, states: Map<string, NodePipelineState>): boolean {
    const step = state.parked ? this.steps.get(state.parked.gateStepId) : undefined;
    if (!state.parked || step?.kind !== "human" || !step.whenBaseMoves) return false;
    return state.parked.doneSeen === undefined || this.doneCount(states) > state.parked.doneSeen;
  }

  /**
   * Remember what a step found, for its own next pass, and return it as the
   * feedback the next step is given. A pass that found nothing forgets the
   * earlier findings: there is nothing left to answer for.
   */
  private async keepFindings(state: NodePipelineState, step: AgentStepSpec, artifacts: Artifact[]): Promise<string | undefined> {
    const findings = artifacts.find((a) => a.kind === "findings");
    if (!findings) return undefined;
    const { readFile } = await import("node:fs/promises");
    const body = (await readFile(findings.ref, "utf8").catch(() => "")).trim();
    // What the file held goes on the record as structure, whatever the step's exit: counting needs the clean passes too.
    const parsed = parseFindings(body, this.spec.findings?.classes);
    await this.deps.ledger.append({
      kind: "found",
      nodeKey: state.nodeKey,
      stepId: step.id,
      findings: parsed.findings,
      ...(parsed.resolved ? { resolved: parsed.resolved } : {}),
      ...(parsed.noteConflicts ? { noteConflicts: parsed.noteConflicts } : {}),
      ...(parsed.dropped.length ? { dropped: parsed.dropped } : {}),
      source: { ref: findings.ref, ...(findings.sha256 ? { sha256: findings.sha256 } : {}) },
    });
    if (parsed.dropped.length) this.log(`${state.nodeKey}: ${step.id} findings: ${parsed.dropped.length} dropped (${parsed.dropped[0]}${parsed.dropped.length > 1 ? "; ..." : ""})`);
    if (!body || /^NO FINDINGS\b/i.test(body)) {
      delete state.refs[`findings:${step.id}`];
      return undefined;
    }
    state.refs[`findings:${step.id}`] = findings.ref;
    return `${step.id} findings:\n${body.split("\n").slice(0, 30).join("\n")}`;
  }

  /**
   * A step that reports findings is handed its own last ones, as the
   * `priorFindings` fact: a second pass has to say of each whether it still
   * holds, and why not if not. Without it two passes over unchanged work gave
   * two verdicts. Only the step's own: what another reader found stays
   * withheld (independence).
   */
  private async priorFindings(state: NodePipelineState, step: AgentStepSpec, context: NodeContext): Promise<void> {
    const ref = step.produces.includes("findings") ? state.refs[`findings:${step.id}`] : undefined;
    if (!ref) return;
    const { readFile } = await import("node:fs/promises");
    const body = (await readFile(ref, "utf8").catch(() => "")).trim();
    if (body) context.facts["priorFindings"] = body.split("\n").slice(0, 40).join("\n");
  }

  // ----- routing, guards, terminals -----

  private async route(
    node: WorkNode,
    state: NodePipelineState,
    fromStepId: string,
    target: RouteTarget,
  ): Promise<void> {
    if (target === "node-done") {
      state.terminal = "done";
      state.stepId = null;
      this.log(`${node.key}: DONE`);
      await this.recordSymbols(node, state);
      await this.releaseWorkspaces(node);
      return;
    }
    if (target === "escalate") {
      await this.escalate(node, state, `routed to escalate from ${fromStepId}`);
      return;
    }
    if (!this.steps.has(target)) {
      throw new Error(`spec: route target "${target}" from ${fromStepId} not defined`);
    }
    // Loop-back = a new round. Re-entering the SAME step is a round too:
    // without the bump the retry's idempotency key would repeat and the
    // adapter would hand back the finished task forever. The GUARD counts per
    // edge: a validate→implement lint slip and a critique→implement findings
    // loop are different budgets (benchmark: a node died at maxRounds on a
    // ktlint slip right after a real fix).
    if (this.stepOrder.indexOf(target) <= this.stepOrder.indexOf(fromStepId)) {
      state.round += 1;
      const edge = `${fromStepId}->${target}`;
      const rounds = (state.rounds ??= {});
      const taken = (rounds[edge] ?? 0) + 1;
      rounds[edge] = taken;
      if (taken > this.spec.pipeline.guards.maxRounds) {
        await this.guardExceeded(node, state, "maxRounds", this.spec.pipeline.guards.maxRounds, taken, edge);
        return;
      }
      // Sent back along this edge before, and the workspace is exactly as it was then: the
      // agent did nothing about the failure, so judging the same work again can only repeat.
      const work = await this.workState(node, state, target);
      if (work) {
        const seen = (state.loopbacks ??= {});
        const failure = this.steps.get(fromStepId)?.kind === "check" ? state.refs["lastCheckFailure"] : undefined;
        const why = (state.refs["lastCheckFailure"] ?? "").split("\n").find((l) => l.trim())?.trim().slice(0, 200);
        if (seen[edge] === work.hash) {
          await this.guardExceeded(node, state, "noProgress", 1, 2, `${edge}: sent back twice with no change to the workspace${why ? `; last failure: ${why}` : ""}`);
          return;
        }
        // The workspace did change. It is still no progress when the same check fails in
        // exactly the same way and the change in between touched nothing the failure names:
        // the agent redid its work instead of answering the failure.
        const before = state.failures?.[edge];
        const signature = failure ? shortHash(failureSignature(failure)) : undefined;
        if (failure && before && before.signature === signature) {
          const names = failureNames(failure);
          const changed = names.length ? await this.changedBetween(work, before.commit) : null;
          if (changed && !changeTouchesFailure(names, changed)) {
            await this.guardExceeded(node, state, "noProgress", 1, 2, `${edge}: the same failure twice, and the change in between touched nothing it names${why ? `; last failure: ${why}` : ""}`);
            return;
          }
        }
        seen[edge] = work.hash;
        if (signature) (state.failures ??= {})[edge] = { signature, commit: work.commit };
        else if (state.failures) delete state.failures[edge];
      }
    }
    await this.enterStep(node, state, target);
  }

  /**
   * A hash of the node's workspace as it stands: the commit it is on and
   * whatever is not committed yet. Null when the guard is off, when the step
   * the work goes back to does not write to the workspace (a read-only step's
   * product is its artifacts, which this does not see), or when the workspace
   * cannot say (not a git checkout, or the adapter cannot reach it). Null
   * means the guard does not act: it never escalates on what it cannot see.
   */
  private async workState(node: WorkNode, state: NodePipelineState, target: string): Promise<WorkState | null> {
    if (this.spec.pipeline.guards.noProgress === "off") return null;
    const step = this.steps.get(target);
    if (!step || step.kind !== "agent" || step.readOnly) return null;
    const role = this.spec.roles[step.role];
    if (!role) return null;
    try {
      const adapter = this.adapter(role.adapter);
      const ws = await adapter.provisionWorkspace(node.key, {
        ...(state.refs["branch"] ? { branch: state.refs["branch"] } : {}),
        ...(state.refs["base"] ? { base: state.refs["base"] } : {}),
      });
      const head = await adapter.exec(ws, ["git", "rev-parse", "HEAD"], { timeoutMs: 30_000 });
      const commit = head.stdout.trim();
      if (head.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(commit)) return null;
      // The tree, not the commit: the same content committed again (an amend, an empty commit) is no change.
      const treeOf = await adapter.exec(ws, ["git", "rev-parse", "HEAD^{tree}"], { timeoutMs: 30_000 });
      const tree = /^[0-9a-f]{40}$/.test(treeOf.stdout.trim()) && treeOf.exitCode === 0 ? treeOf.stdout.trim() : commit;
      const status = await adapter.exec(ws, ["git", "status", "--porcelain"], { timeoutMs: 30_000 });
      const diff = await adapter.exec(ws, ["git", "diff", "HEAD"], { timeoutMs: 30_000 });
      if (status.exitCode !== 0 || diff.exitCode !== 0) return null;
      const uncommitted = status.stdout.split("\n").map((l) => l.slice(3).split(" -> ").pop()!.trim()).filter(Boolean);
      const hash = shortHash(`${tree}\0${status.stdout}\0${diff.stdout}`);
      return { hash, commit, uncommitted, exec: (command) => adapter.exec(ws, command, { timeoutMs: 30_000 }) };
    } catch {
      return null;
    }
  }

  /** The files that differ between an earlier commit and the workspace now, committed or not. Null when git cannot say. */
  private async changedBetween(work: WorkState, since: string): Promise<string[] | null> {
    try {
      const res = await work.exec(["git", "diff", "--name-only", since, "HEAD"]);
      if (res.exitCode !== 0) return null;
      return [...new Set([...res.stdout.split("\n").map((l) => l.trim()).filter(Boolean), ...work.uncommitted])];
    } catch {
      return null;
    }
  }

  private async enterStep(
    node: WorkNode,
    state: NodePipelineState,
    stepId: string,
  ): Promise<void> {
    state.hops += 1;
    if (state.hops > this.spec.pipeline.guards.maxHops) {
      await this.guardExceeded(node, state, "maxHops", this.spec.pipeline.guards.maxHops, state.hops);
      return;
    }
    state.stepId = stepId;
    delete state.activeTask;
    delete state.groupTasks;
  }

  private async guardExceeded(
    node: WorkNode,
    state: NodePipelineState,
    guard: "maxRounds" | "maxHops" | "budget" | "timeout" | "noProgress",
    limit: number,
    actual: number,
    detail?: string,
  ): Promise<void> {
    await this.deps.ledger.append({
      kind: "guard-exceeded",
      nodeKey: node.key,
      exceeded: { guard, limit, actual, nodeKey: node.key, ...(detail ? { detail } : {}) },
    });
    await this.escalate(
      node,
      state,
      guard === "noProgress" ? `no progress on ${detail ?? "a loop-back"}` : `guard ${guard} exceeded${detail ? ` on ${detail}` : ""}: ${actual} vs limit ${limit}`,
    );
  }

  /**
   * Dispatch-time budget check — the guard bites BEFORE spend, never after a
   * successful exit. Returns the per-task limits for `shares` tasks dispatched
   * together (the remaining node headroom split evenly, capped by the spec's
   * per-task ceilings), or null when the node is exhausted — in which case the
   * `budget` guard has already fired and the caller must return.
   */
  private async dispatchLimits(
    node: WorkNode,
    state: NodePipelineState,
    shares: number,
  ): Promise<NonNullable<TaskRequest["limits"]> | null> {
    const b = this.spec.budgets;
    const limits: NonNullable<TaskRequest["limits"]> = {};
    if (b?.perTask?.usd !== undefined) limits.usd = b.perTask.usd;
    if (b?.perTask?.maxTurns !== undefined) limits.maxTurns = b.perTask.maxTurns;
    if (b?.perTask?.timeoutMs !== undefined) limits.timeoutMs = b.perTask.timeoutMs;
    if (b?.perNodeUsd !== undefined) {
      const spent = state.spend.usd ?? 0;
      const remaining = b.perNodeUsd - spent;
      if (remaining <= (b.dispatchFloorUsd ?? 0)) {
        await this.guardExceeded(node, state, "budget", b.perNodeUsd, spent);
        return null;
      }
      const share = remaining / Math.max(1, shares);
      limits.usd = limits.usd === undefined ? share : Math.min(limits.usd, share);
    }
    return limits;
  }

  /** Stable across controller crashes; distinct across reopen generations. */
  /** What a `dispatched` event says about the run beyond its task: who it ran as and where in the node's life it fell. */
  /**
   * Files what this dispatch hands the agent, and returns what the
   * `dispatched` event says of it. Off unless the host asked for cases and
   * the adapter can file evidence. A case that cannot be written is one log
   * line: the dispatch goes ahead without it.
   */
  private async recordCase(adapter: Adapter, ws: WorkspaceRef, node: WorkNode, state: NodePipelineState, stepId: string, request: TaskRequest): Promise<{ case?: { ref: string; sha256: string } }> {
    if (!this.deps.cases || !adapter.recordEvidence) return {};
    try {
      const built = await buildCase(adapter, ws, request, { engagement: this.spec.name, node: node.key, step: stepId, run: this.taskKey(node, state, stepId), refs: state.refs });
      const { text, sha256 } = serializeCase(built);
      const ref = await adapter.recordEvidence(node.key, `case-${stepId}-g${state.generation ?? 0}r${state.round}.json`, text);
      return { case: { ref, sha256 } };
    } catch (err) {
      this.log(`${node.key}: could not file the case for ${stepId}: ${(err as Error).message}`);
      return {};
    }
  }

  private runFacts(node: WorkNode, state: NodePipelineState, stepId: string, roleName: string, readOnly: boolean) {
    const model = this.spec.roles[roleName]?.model;
    return {
      run: { kind: "run" as const, id: this.taskKey(node, state, stepId) },
      role: roleName,
      ...(model ? { model } : {}),
      round: state.round,
      generation: state.generation ?? 0,
      ...(readOnly ? { readOnly: true } : {}),
    };
  }

  /** What an `exited` event says beyond the exit: the dispatch it ends, what it cost, what the agent said, what it left. */
  private exitFacts(node: WorkNode, state: NodePipelineState, stepId: string, task: TaskRef | undefined, result: { exit: ExitKind; spend: NodePipelineState["spend"]; summary?: string; commit?: Ref; violations?: string[] }, exit: ExitKind) {
    const spend = Object.fromEntries(Object.entries(result.spend).filter(([, v]) => typeof v === "number" && v > 0));
    // Kept with the node, so what is recorded about the finished work later can name the commit by the same id.
    if (result.commit) state.refs["commit"] = result.commit.id;
    return {
      ...(task ? { task } : {}),
      run: { kind: "run" as const, id: this.taskKey(node, state, stepId) },
      ...(Object.keys(spend).length ? { spend } : {}),
      ...(result.summary ? { summary: result.summary } : {}),
      ...(result.commit ? { commit: result.commit } : {}),
      ...(result.exit !== exit ? { reported: result.exit } : {}),
      ...(result.violations?.length ? { violations: result.violations } : {}),
    };
  }

  /**
   * With `symbols` in the spec: when a node is done, record the declarations
   * its change touched, read from the files as they stand on its branch.
   * Whatever goes wrong here is logged and the node is done all the same:
   * this describes the work, it does not judge it.
   */
  private async recordSymbols(node: WorkNode, state: NodePipelineState): Promise<void> {
    const cfg = this.spec.symbols;
    if (!cfg?.languages.length) return;
    try {
      const writer = this.spec.pipeline.steps.find((s) => s.kind === "agent" && !s.readOnly);
      const role = writer && writer.kind === "agent" ? this.spec.roles[writer.role] : undefined;
      if (!role) return;
      const adapter = this.adapter(role.adapter);
      const ws = await adapter.provisionWorkspace(node.key, {
        ...(state.refs["branch"] ? { branch: state.refs["branch"] } : {}),
        ...(state.refs["base"] ? { base: state.refs["base"] } : {}),
      });
      const base = state.refs["base"] ?? "main";
      const baseRef = await this.baseRef(adapter, ws, state);
      const head = (await adapter.exec(ws, ["git", "rev-parse", "HEAD"], { timeoutMs: 30_000 })).stdout.trim();
      // The commit under the id the adapter gave it, when that is the commit the branch is on.
      const known = state.refs["commit"];
      const commit: Ref | undefined = known && /^[0-9a-f]{40}$/.test(head) && known.endsWith(head) ? { kind: "commit", id: known, version: head } : undefined;
      const repoId = commit && /\/commit\/[0-9a-f]{40}$/.test(commit.id) ? commit.id.replace(/\/commit\/[0-9a-f]{40}$/, "") : undefined;
      const max = cfg.max ?? 300;
      for (const language of cfg.languages) {
        const endings = SYMBOL_LANGUAGES[language] ?? [];
        const diff = await adapter.exec(ws, ["git", "diff", "--unified=0", "--merge-base", baseRef, "--", ...endings.map((e) => `*${e}`)], { timeoutMs: 60_000 });
        if (diff.exitCode !== 0) {
          this.log(`${node.key}: symbols not recorded: git diff against ${base} exited ${diff.exitCode}`);
          return;
        }
        const files = changedLines(diff.stdout);
        const symbols: Array<{ ref: Ref; name: string; kind: string; path: string; lines: [number, number]; within?: Ref }> = [];
        const partial: string[] = [];
        let omitted = 0;
        const refOf = (id: string): Ref => ({ kind: "symbol", id: repoId ? `${repoId}/${id}` : id });
        for (const [path, ranges] of files) {
          const shown = await adapter.exec(ws, ["git", "show", `HEAD:${path}`], { timeoutMs: 30_000 });
          if (shown.exitCode !== 0) continue;
          const read = await kotlinDeclarations(shown.stdout, path);
          if (read.partial) partial.push(path);
          for (const d of touchedDeclarations(read.declarations, ranges)) {
            if (symbols.length >= max) { omitted += 1; continue; }
            symbols.push({ ref: refOf(d.id), name: d.name, kind: d.kind, path, lines: d.lines, ...(d.within ? { within: refOf(d.within) } : {}) });
          }
        }
        if (files.size === 0) continue;
        await this.deps.ledger.append({
          kind: "symbols-touched", nodeKey: node.key, language, base,
          ...(commit ? { commit } : {}),
          ...(repoId ? { repo: { kind: "repo" as const, id: repoId } } : {}),
          files: files.size, symbols,
          ...(partial.length ? { partial } : {}),
          ...(omitted ? { omitted } : {}),
        });
        this.log(`${node.key}: ${symbols.length} ${language} symbol(s) touched in ${files.size} file(s)${omitted ? `, ${omitted} more not listed` : ""}`);
      }
    } catch (e) {
      this.log(`${node.key}: symbols not recorded: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private human(name?: string): Ref {
    return { kind: "actor", id: `human/${name ?? "operator"}` };
  }

  private self(): Ref {
    return { kind: "actor", id: `controller/${this.claimId}` };
  }

  /**
   * Write down the work graph and the settings this run uses, each only when
   * it differs from what the ledger last recorded. A run that changes nothing
   * adds nothing, so a loop that starts the controller every two minutes does
   * not fill the log.
   */
  private async recordPlan(): Promise<void> {
    const { createHash } = await import("node:crypto");
    const hashOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
    const { events } = await this.deps.ledger.load();
    let lastGraph: string | undefined;
    let lastConfig: string | undefined;
    for (const { event } of events) {
      if (event.kind === "graph-derived") lastGraph = event.hash;
      else if (event.kind === "configured") lastConfig = event.hash;
    }

    const nodes = this.graph.nodes.map((n) => ({
      key: n.key,
      dependsOn: [...n.dependsOn].sort(),
      ...(n.title ? { title: n.title } : {}),
      ...(n.tracking ? { tracking: n.tracking } : {}),
      ...(n.orderingHint !== undefined ? { orderingHint: n.orderingHint } : {}),
      ...(n.group ? { group: n.group } : {}),
      // A document's content hash is part of the graph's hash: a changed spec is a changed plan, and is recorded as one.
      ...(n.specs?.length ? { specs: n.specs } : {}),
    }));
    const graphHash = hashOf(nodes);
    if (graphHash !== lastGraph) {
      await this.deps.ledger.append({ kind: "graph-derived", derivedFrom: this.graph.derivedFrom, hash: graphHash, nodes });
    }

    const roles = Object.entries(this.spec.roles)
      .map(([role, b]) => ({ role, adapter: b.adapter, ...(b.model ? { model: b.model } : {}) }))
      .sort((a, b) => a.role.localeCompare(b.role));
    const steps = this.spec.pipeline.steps.map((st) => ({ id: st.id, kind: st.kind, ...("role" in st && st.role ? { role: st.role } : {}) }));
    const settings = {
      ...(this.spec.engagement?.mode ? { mode: this.spec.engagement.mode } : {}),
      roles,
      steps,
      guards: { ...this.spec.pipeline.guards } as Record<string, number | string>,
      ...(this.spec.budgets ? { budgets: this.spec.budgets as Record<string, unknown> } : {}),
      ...(this.spec.scheduling?.maxConcurrent !== undefined ? { maxConcurrent: this.spec.scheduling.maxConcurrent } : {}),
    };
    const configHash = hashOf(settings);
    if (configHash !== lastConfig) {
      await this.deps.ledger.append({ kind: "configured", hash: configHash, ...settings });
    }
  }

  private taskKey(node: WorkNode, state: NodePipelineState, stepId: string): string {
    const gen = state.generation ? `g${state.generation}` : "";
    return `${this.spec.name}/${node.key}/${stepId}/${gen}r${state.round}`;
  }

  /** S1/S2: the engagement's goal-spec and briefing lead every agent's reading list. */
  private specBriefs(): string[] {
    const e = this.spec.engagement;
    return [e?.goalSpec, e?.briefing].filter((p): p is string => typeof p === "string");
  }

  private violationFeedback(stepId: string, violations: string[]): string {
    return `${stepId} violated harness guarantees (the harness enforced them; fix the behaviour, do not retry the same action):\n- ${violations.join("\n- ")}`;
  }

  private async escalate(
    node: WorkNode,
    state: NodePipelineState,
    summary: string,
  ): Promise<void> {
    state.terminal = "escalated";
    if (state.stepId !== null) state.escalatedAt = state.stepId;
    state.stepId = null;
    delete state.activeTask;
    await this.deps.ledger.append({ kind: "escalated", nodeKey: node.key, summary });
    await this.transitionBusiness(node, state, this.spec.work.transitions?.onEscalate);
    this.log(`${node.key}: ESCALATED: ${summary}`);
    await this.announce("escalated", node, { ...(state.escalatedAt ? { step: state.escalatedAt } : {}), reason: summary });
  }

  /**
   * Tells a person a node has stopped for them, after the ledger has it. A
   * notice that cannot be sent is a log line and nothing more: the stop is
   * already on the ledger, and a run is never held up or failed by a webhook.
   */
  private async announce(kind: NoticeKind, node: WorkNode, what: Pick<Notice, "reason" | "step" | "pullRequest" | "next">): Promise<void> {
    const cfg = this.deps.notify;
    if (!cfg || (cfg.on && !cfg.on.includes(kind))) return;
    try {
      await cfg.notifier.notify({
        kind,
        engagement: this.spec.name,
        node: node.key,
        ...(node.title ? { title: node.title } : {}),
        ...what,
        ...(cfg.evidenceRoot ? { evidence: `${cfg.evidenceRoot.replace(/\/+$/, "")}/${node.key}` } : {}),
        at: new Date().toISOString(),
      });
    } catch (err) {
      this.log(`${node.key}: could not send the ${kind} notice: ${(err as Error).message}`);
    }
  }

  // ----- helpers -----

  private async dispatchable(
    node: WorkNode,
    states: Map<string, NodePipelineState>,
  ): Promise<boolean> {
    if (node.meta["held"]) return false; // provider hold (e.g. upstream outside engagement)
    // Several nodes stopped on one question: no new node starts until it is answered. One a person sent back does.
    if (this.waveHold && !(states.get(node.key)?.generation ?? 0)) return false;
    for (const dep of node.dependsOn) {
      if (states.get(dep)?.terminal !== "done") return false;
    }
    // An earlier engagement this node rests on is not settled: wait, and say why once.
    const waiting = this.upstream.flatMap((imp) => upstreamBlockers(imp, node.key));
    if (waiting.length) {
      const why = waiting.join("; ");
      if (this.waitingOn.get(node.key) !== why) this.log(`${node.key}: waiting on an earlier engagement: ${why}`);
      this.waitingOn.set(node.key, why);
      return false;
    }
    this.waitingOn.delete(node.key);
    // Cap counts STARTED, live, unparked nodes — not active tasks: a node
    // enters the pipeline one tick before its first task exists (wave-1
    // benchmark bug: three dispatched under a cap of two).
    if (this.activeNodes(states) >= (this.spec.scheduling?.maxConcurrent ?? 4)) return false;
    const readiness = await this.deps.provider.readiness(this.providerConfig, node.key);
    if (!readiness.ready) {
      this.log(`${node.key}: not ready (${readiness.blockedBy.join(", ")})`);
      return false;
    }
    return true;
  }

  /** Nodes that hold a place under `maxConcurrent`: started, live, not parked, and not still waiting for a place. */
  private activeNodes(states: Map<string, NodePipelineState>): number {
    let active = 0;
    for (const s of states.values()) {
      if (s.stepId !== null && !s.terminal && !s.parked && !s.waiting) active += 1;
    }
    return active;
  }

  /** A person's note, given when the node was reopened or its gate refused, goes to every agent that works on or judges the node. */
  private humanNote(state: NodePipelineState, context: NodeContext): void {
    const note = state.refs["humanNote"];
    if (note) context.facts["humanNote"] = note;
  }

  /**
   * What a read-only role diffs against: the commit the node's branch left its
   * base at, as the `baseRevision` fact. Read-only steps are the ones that
   * judge a change: reviewers, critics, judges. The `base` fact is a branch name; on
   * a feature-branch base it also holds commits the node did not make, and in
   * a sandbox git may know it only as `origin/<base>`. Nothing is added when
   * git cannot say.
   */
  private async reviewBase(adapter: Adapter, ws: WorkspaceRef, state: NodePipelineState, context: NodeContext): Promise<void> {
    const { pinned } = await this.pinBase(adapter, ws, state);
    if (pinned) context.facts["baseRevision"] = pinned;
  }

  private async transitionBusiness(
    node: WorkNode,
    state: NodePipelineState,
    to: string | undefined,
  ): Promise<void> {
    if (!to) return;
    await this.deps.provider.onTransition(this.providerConfig, node.key, {
      to,
      refs: state.refs,
      cause: `controller: pipeline ${state.stepId ?? "start"}`,
    });
    await this.deps.ledger.append({
      kind: "exited",
      nodeKey: node.key,
      stepId: `business:${to}`,
      exit: "handoff",
      artifacts: [],
    });
  }

  private async nodeStates(): Promise<Map<string, NodePipelineState>> {
    const { nodes } = await this.deps.ledger.load();
    return new Map(nodes.map((n) => [n.nodeKey, n]));
  }

  private freshState(nodeKey: string): NodePipelineState {
    return { nodeKey, stepId: null, round: 0, hops: 0, spend: {}, refs: {} };
  }

  private async anyRunning(): Promise<boolean> {
    if (this.checksRunning()) return true;
    const states = await this.nodeStates();
    for (const s of states.values()) if (s.activeTask || s.groupTasks) return true;
    return false;
  }

  private adapter(id: string): Adapter {
    const a = this.deps.adapters[id];
    if (!a) throw new Error(`spec: adapter "${id}" not registered`);
    return a;
  }

  /**
   * The adapter that holds a node's workspace, where check steps run: the
   * one bound to the first agent or judge step of the pipeline, since that
   * is where the work is. Not the first adapter registered: a role declared
   * first and used by no step (a spare local reviewer in an all-t3 pipeline)
   * would otherwise run the checks in a workspace no agent wrote to. A
   * pipeline with one adapter gets that adapter either way.
   */
  private workAdapter(): Adapter {
    for (const step of this.spec.pipeline.steps) {
      if (step.kind !== "agent" && step.kind !== "judge") continue;
      const bound = this.spec.roles[step.role];
      const adapter = bound ? this.deps.adapters[bound.adapter] : undefined;
      if (adapter) return adapter;
    }
    return this.anyAdapter();
  }

  private anyAdapter(): Adapter {
    const first = Object.values(this.deps.adapters)[0];
    if (!first) throw new Error("no adapters registered");
    return first;
  }
}
