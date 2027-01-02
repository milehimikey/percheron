/**
 * Replay: run a recorded dispatch again, with a different contract or model
 * if asked, and say whether the pipeline's checks pass on what comes out.
 *
 * A case (see `cases.ts`) says what an agent was given and where its
 * workspace stood. A replay puts a workspace back at that commit, applies the
 * uncommitted changes the case kept, hands a new agent the same task, and
 * then runs the check steps the pipeline runs after that step. It answers one
 * question before a paid engagement asks it: does this contract, on this
 * model, still get this node through its checks?
 *
 * Asked of several bindings at once it is a comparison (`replayCompare`):
 * each case under each binding, as often as asked, every run in its own
 * workspace and on its own branch, in an order drawn per case from a seed
 * the report keeps. A binding is an adapter and the model it is asked for.
 * The adapter's settings are its `adapters.<id>` block in the spec, so a
 * model of another vendor is a binding like any other once there is an
 * adapter for it that declares `detachedWorkspaces`.
 *
 * "Passed" means those checks pass. It does not mean the agent did what the
 * original did, and the original's exit is not compared.
 *
 * A replay is not part of the engagement. It writes nothing to the ledger,
 * claims nothing, moves no node. It works on its own branch in its own
 * workspace, and its report is a file. It is a real agent run and it spends
 * what one spends; the case's own limits are its ceiling.
 *
 * What a replay cannot put back is named in the report's `drift`, never
 * passed over: a brief whose content has changed since, untracked files (a
 * case keeps their names only), a patch that was too large to keep.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { Adapter, TaskRequest, TaskResult, WorkspaceRef } from "../contracts/adapter.js";
import { readAt } from "./cases.js";
import type { DispatchCase } from "./cases.js";
import { failureExcerpt } from "./controller.js";
import type { CheckStepSpec, StepSpec } from "./spec.js";

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/** A replay with no deadline of its own is stopped after this long. */
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

export interface ReplayOptions {
  /** Names this replay: its workspace, its branch, its folder. */
  id: string;
  /** Where the replay keeps its own files: the contract as recorded, the patch, the report. */
  dir: string;
  /** A contract file to try in place of the one the case recorded. */
  contract?: string;
  /**
   * A model to try in place of the one the case recorded. Null: none is named
   * and the adapter uses its own default, which is what a binding to another
   * adapter means when it names no model.
   */
  model?: string | null;
  /** What this run is called in a comparison, and which adapter it is on. Set by `replayCompare`. */
  binding?: { name: string; adapter: string };
  /** Which run of the same case and binding this is, from 1. */
  repeat?: number;
  /** Keep the workspace whatever the outcome. Otherwise it is kept only when the replay did not pass. */
  keep?: boolean;
  pollMs?: number;
  log?: (line: string) => void;
}

export interface ReplayCheck {
  step: string;
  command: string;
  exitCode: number;
  seconds: number;
  /** The part of a failing command's output worth reading first. */
  excerpt?: string;
}

export interface ReplayReport {
  replay: string;
  at: string;
  /** The binding this ran under, and which repeat of it, when it is one run of a comparison. */
  binding?: { name: string; adapter: string };
  repeat?: number;
  case: { file?: string; sha256?: string; engagement: string; node: string; step: string; run: string; at: string };
  /** What ran, and whether it differs from what the case recorded. */
  contract: { ref: string; sha256: string; changed: boolean };
  model: { used?: string; recorded?: string; changed: boolean };
  /** What could not be put back as it was. Empty: the agent met what the original met. */
  drift: string[];
  /** `usd` and `turns` are absent when the adapter did not report them. `seconds` is the adapter's figure, or the replay's own clock from dispatch to exit. */
  agent: { exit: TaskResult["exit"]; usd?: number; turns?: number; seconds: number; summary?: string; violations?: string[]; transcript?: string };
  /** The check steps the pipeline runs after this step, as far as they were run. */
  checks: ReplayCheck[];
  /** Check steps that were not run, and why. */
  notRun: string[];
  /** True: the agent exited done and every check passed. False: it did not. Null: there was nothing to check. */
  passed: boolean | null;
  why: string;
  workspace: { branch: string; location?: string; kept: boolean; from: string; left?: string; files: string[] };
}

/**
 * The check steps a pipeline runs on a step's work: follow `on.done` from it,
 * through checks and through steps that change nothing (a read-only agent, a
 * judge), and stop at the first step that needs a person or writes again. An
 * irreversible check is never among them; the loader puts a gate before it.
 */
export function checksAfter(steps: readonly StepSpec[], from: string): { checks: CheckStepSpec[]; stoppedAt: string } {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const checks: CheckStepSpec[] = [];
  const seen = new Set<string>([from]);
  let next = byId.get(from)?.on.done;
  for (;;) {
    if (next === undefined) return { checks, stoppedAt: "the end of the pipeline" };
    if (next === "node-done" || next === "escalate") return { checks, stoppedAt: next };
    const step = byId.get(next);
    if (!step || seen.has(next)) return { checks, stoppedAt: next };
    seen.add(next);
    if (step.kind === "human") return { checks, stoppedAt: `the gate ${step.id}` };
    if (step.kind === "agent" && !step.readOnly) return { checks, stoppedAt: `the step ${step.id}, which writes` };
    if (step.kind === "check") {
      if (step.irreversible) return { checks, stoppedAt: `the irreversible step ${step.id}` };
      checks.push(step);
    }
    next = step.on.done;
  }
}

async function git(adapter: Adapter, ws: WorkspaceRef, args: string[]): Promise<string | null> {
  const res = await adapter.exec(ws, ["git", ...args]).catch(() => null);
  return res && res.exitCode === 0 ? res.stdout : null;
}

export async function replayCase(
  adapter: Adapter,
  steps: readonly StepSpec[],
  c: DispatchCase,
  opts: ReplayOptions,
  source: { file?: string; sha256?: string } = {},
): Promise<ReplayReport> {
  const log = opts.log ?? (() => {});
  if (!steps.some((s) => s.id === c.step)) throw new Error(`replay: the pipeline has no step "${c.step}" any more, so there is nothing to say which checks follow it`);
  if (!c.workspace.head) throw new Error("replay: the case does not say which commit the workspace stood at");
  const head = c.workspace.head;
  await mkdir(opts.dir, { recursive: true });
  const drift: string[] = [];

  // The contract: the one asked for, or the one the agent read then, written out again.
  let contractRef: string;
  let contractText: string;
  if (opts.contract) {
    contractRef = resolve(opts.contract);
    contractText = await readFile(contractRef, "utf8").catch(() => {
      throw new Error(`replay: the contract ${contractRef} cannot be read`);
    });
  } else {
    if (c.contract.content === null) throw new Error(`replay: the case could not read its contract (${c.contract.ref}) when it was written; name one with --contract`);
    contractText = c.contract.content;
    contractRef = join(opts.dir, `contract-${c.role.replace(/[^\w.-]/g, "_")}.md`);
    await writeFile(contractRef, contractText);
  }
  const model = opts.model === null ? undefined : (opts.model ?? c.model);

  // The workspace: its own branch, cut at the commit the case stood at.
  const branch = `replay/${c.node}-${opts.id}`;
  const ws = await adapter.provisionWorkspace(`replay-${c.node}-${opts.id}`, { branch, base: head }).catch((err: Error) => {
    throw new Error(`replay: no workspace could be cut at ${head.slice(0, 12)}, the commit the case stood at. It may no longer be in this repository. (${err.message.slice(0, 300)})`);
  });
  const at = (await git(adapter, ws, ["rev-parse", "HEAD"]))?.trim();
  if (at !== head) {
    await adapter.releaseWorkspace(ws).catch(() => {});
    throw new Error(`replay: the workspace stands at ${at?.slice(0, 12) ?? "an unknown commit"}, not at ${head.slice(0, 12)} where the case stood`);
  }
  // Kept for a person to look into only once there is an outcome to look into.
  let kept = false;
  try {
    if (c.workspace.patch) {
      const patchFile = join(opts.dir, "case.patch");
      await writeFile(patchFile, c.workspace.patch);
      const applied = await adapter.exec(ws, ["git", "apply", "--binary", "--whitespace=nowarn", patchFile]);
      if (applied.exitCode !== 0) throw new Error(`replay: the case's uncommitted changes do not apply at ${head.slice(0, 12)}: ${applied.stderr.trim().slice(0, 400)}`);
    } else if (c.workspace.patchBytes) {
      drift.push(`the workspace had ${c.workspace.patchBytes} bytes of uncommitted changes, too large for the case to keep; the replay starts without them`);
    }
    if (c.workspace.untracked.length) {
      const names = c.workspace.untracked.slice(0, 8).join(", ");
      drift.push(`${c.workspace.untracked.length} untracked file(s) were in the workspace and a case keeps their names only: ${names}${c.workspace.untracked.length > 8 ? ", ..." : ""}`);
    }
    for (const brief of c.context.briefs) {
      const now = await readAt(adapter, ws, brief.ref);
      if (now === null) drift.push(`the brief ${brief.ref} cannot be read now`);
      else if (brief.sha256 === null) drift.push(`the brief ${brief.ref} could not be read at the time and can be now`);
      else if (sha256(now) !== brief.sha256) drift.push(`the brief ${brief.ref} has changed since the case was written`);
    }

    const { checks, stoppedAt } = checksAfter(steps, c.step);
    const request: TaskRequest = {
      idempotencyKey: `replay:${opts.id}:${c.run}`,
      role: c.role,
      ...(model ? { model } : {}),
      contractRef,
      context: { key: c.node, ...(c.context.title ? { title: c.context.title } : {}), briefRefs: c.context.briefs.map((b) => b.ref), facts: { ...c.context.facts } },
      ...(c.inputs ? { inputs: c.inputs } : {}),
      workspace: ws,
      ...(c.readOnly ? { readOnly: true } : {}),
      ...(c.blindTo?.length ? { blindTo: c.blindTo } : {}),
      produces: [...c.produces] as TaskRequest["produces"],
      ...(c.limits ? { limits: c.limits } : {}),
    };
    log(`${c.node}/${c.step}: replaying as ${c.role}${model ? ` on ${model}` : ""} at ${head.slice(0, 12)}`);
    const dispatched = Date.now();
    const task = await adapter.createTask(request);
    const deadline = Date.now() + (c.limits?.timeoutMs ?? DEFAULT_TIMEOUT_MS) + 60_000;
    let result: TaskResult | undefined;
    for (;;) {
      const status = await adapter.status(task);
      if (status.state === "exited") {
        result = status.result;
        break;
      }
      if (Date.now() > deadline) {
        await adapter.cancel(task).catch(() => {});
        result = { exit: "failed", artifacts: [], spend: {}, violations: ["timeout: the replay stopped waiting for the task"] };
        break;
      }
      await new Promise((r) => setTimeout(r, opts.pollMs ?? 5000));
    }
    const seconds = Math.round((result.spend.wallClockMs ?? Date.now() - dispatched) / 1000);
    log(`${c.node}/${c.step}: the agent exited ${result.exit}`);

    const ran: ReplayCheck[] = [];
    const notRun: string[] = [];
    let passed: boolean | null;
    let why: string;
    if (result.exit !== "done") {
      passed = false;
      why = `the agent exited ${result.exit}${result.violations?.length ? ` (${result.violations.join("; ")})` : ""}`;
      notRun.push(...checks.map((s) => `${s.id}: the agent did not exit done`));
    } else if (c.readOnly) {
      passed = null;
      why = "the step is read-only: it changes nothing a check could pass or fail";
    } else if (checks.length === 0) {
      passed = null;
      why = `no check step follows ${c.step} before ${stoppedAt}`;
    } else {
      const base = c.workspace.baseRevision ?? c.workspace.base ?? "main";
      let failed: ReplayCheck | undefined;
      for (const step of checks) {
        if (failed) {
          notRun.push(`${step.id}: ${failed.step} failed first`);
          continue;
        }
        for (const argv of step.run) {
          if (argv.some((a) => a.includes("{signedBy}"))) {
            notRun.push(`${step.id}: \`${argv.join(" ")}\` needs a sign-off, and a replay has none`);
            continue;
          }
          const cmd = argv.map((a) => a.replaceAll("{key}", c.node).replaceAll("{base}", base));
          const started = Date.now();
          const res = await adapter.exec(ws, cmd);
          const check: ReplayCheck = { step: step.id, command: cmd.join(" "), exitCode: res.exitCode, seconds: Math.round((Date.now() - started) / 1000) };
          log(`${c.node}/${c.step}: ${check.command} -> ${res.exitCode} (${check.seconds}s)`);
          if (res.exitCode !== 0) {
            const raw = `${res.stdout}\n${res.stderr}`;
            check.excerpt = failureExcerpt(raw);
            await writeFile(join(opts.dir, `check-${step.id.replace(/[^\w.-]/g, "_")}.txt`), `$ ${check.command}\nexit ${res.exitCode}\n\n${raw}`);
            failed = check;
          }
          ran.push(check);
          if (failed) break;
        }
      }
      passed = !failed;
      why = failed ? `${failed.command} exited ${failed.exitCode} at step ${failed.step}` : `${ran.length} check command(s) passed, up to ${stoppedAt}`;
    }

    const left = (await git(adapter, ws, ["rev-parse", "HEAD"]))?.trim();
    const names = new Set<string>();
    for (const out of [await git(adapter, ws, ["diff", "--name-only", head]), await git(adapter, ws, ["ls-files", "--others", "--exclude-standard"])]) {
      for (const f of (out ?? "").split("\n")) if (f.trim()) names.add(f.trim());
    }
    kept = !!opts.keep || passed !== true;
    return {
      replay: opts.id,
      at: new Date().toISOString(),
      ...(opts.binding ? { binding: opts.binding } : {}),
      ...(opts.repeat !== undefined ? { repeat: opts.repeat } : {}),
      case: { ...source, engagement: c.engagement, node: c.node, step: c.step, run: c.run, at: c.at },
      contract: { ref: contractRef, sha256: sha256(contractText), changed: sha256(contractText) !== c.contract.sha256 },
      model: { ...(model ? { used: model } : {}), ...(c.model ? { recorded: c.model } : {}), changed: model !== c.model },
      drift,
      agent: {
        exit: result.exit,
        ...(result.spend.usd !== undefined ? { usd: result.spend.usd } : {}),
        ...(result.turns !== undefined ? { turns: result.turns } : {}),
        seconds,
        ...(result.summary ? { summary: result.summary } : {}),
        ...(result.violations?.length ? { violations: result.violations } : {}),
        ...(result.transcriptRef ? { transcript: result.transcriptRef } : {}),
      },
      checks: ran,
      notRun,
      passed,
      why,
      workspace: { branch, ...(kept ? { location: ws.location } : {}), kept, from: head, ...(left ? { left } : {}), files: [...names].sort() },
    };
  } finally {
    if (!kept) await adapter.releaseWorkspace(ws).catch(() => {});
  }
}

/** One line a person reads first. */
export function replayLine(r: ReplayReport): string {
  const verdict = r.passed === true ? "passed" : r.passed === false ? "FAILED" : "no verdict";
  const what = [r.contract.changed ? "contract changed" : "contract as recorded", r.model.changed ? `model ${r.model.used ?? "default"} (was ${r.model.recorded ?? "default"})` : `model ${r.model.used ?? "default"}`].join(", ");
  return `${r.case.node}/${r.case.step}: ${verdict}: ${r.why} [${what}${r.agent.usd !== undefined ? `, $${r.agent.usd.toFixed(2)}` : ""}${r.drift.length ? `, ${r.drift.length} thing(s) not as they were` : ""}]`;
}

/**
 * What a replay is run under. `adapter` is an id under the spec's `adapters`,
 * whose block there is the adapter's settings; absent, it is the adapter the
 * case's role is bound to. `model` is in the adapter's own words; absent with
 * an adapter named, the adapter's default; absent with none, the model the
 * case recorded.
 */
export interface ReplayBinding {
  /** As it was named, and as the table shows it. */
  name: string;
  adapter?: string;
  model?: string;
}

const listed = (values: readonly string[]) => values.flatMap((v) => v.split(",")).map((v) => v.trim());

/**
 * The bindings a command line names. `--model a,b` is two models on the
 * role's own adapter; `--binding <adapter>[/<model>]` names the adapter too,
 * split at the first slash, so a model id may hold slashes and colons of its
 * own. Either may be given more than once. None named: one binding, the case
 * as recorded.
 */
export function bindingsNamed(models: readonly string[], bindings: readonly string[]): ReplayBinding[] {
  const out: ReplayBinding[] = [];
  for (const m of listed(models)) {
    if (!m) throw new Error("replay: --model names no model");
    out.push({ name: m, model: m });
  }
  for (const b of listed(bindings)) {
    const cut = b.indexOf("/");
    const adapter = cut < 0 ? b : b.slice(0, cut);
    const model = cut < 0 ? "" : b.slice(cut + 1);
    if (!adapter || (cut >= 0 && !model)) throw new Error(`replay: --binding takes <adapter> or <adapter>/<model>, and "${b}" is neither`);
    out.push({ name: b, adapter, ...(model ? { model } : {}) });
  }
  const twice = out.find((b, i) => out.findIndex((o) => o.name === b.name) !== i);
  if (twice) throw new Error(`replay: "${twice.name}" is named twice; to run a binding more than once use --repeat`);
  return out.length ? out : [{ name: "as recorded" }];
}

/** A generator of numbers in [0, 1) that gives the same run for the same seed (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates, on a copy. */
export function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** One run of one case under one binding. Null is "not known": the adapter did not report it, or the run never started. */
export interface ReplayRow {
  binding: string;
  adapter: string;
  /** The model asked for. Absent: the adapter's default. */
  model?: string;
  repeat: number;
  passed: boolean | null;
  usd: number | null;
  turns: number | null;
  seconds: number | null;
  /** The first check that failed, or how the agent exited when it did not exit done. */
  failed?: string;
  why: string;
  /** The run's own report. Absent when the replay was refused before it began. */
  report?: string;
  /** Set when the replay was refused (a commit that is gone, a patch that does not apply) or not started (the ceiling): `why` says which. */
  refused?: true;
}

/** What a comparison run under `--max-usd` did about it. */
export interface ReplayCeiling {
  maxUsd: number;
  /** Every run at its case's own task limit. */
  worstCaseUsd: number;
  /** Spend as reported, with the task limit in place of a figure a run did not report. The ceiling is held against this. */
  countedUsd: number;
  /** Bindings with a run that reported no spend: the ceiling cannot be kept for them, only the pessimistic reading of it. */
  unreported: string[];
  /** How many runs were not started because the next one could have passed the ceiling. */
  notStarted: number;
}

export interface ReplayComparison {
  at: string;
  /** The order of every case's runs was drawn from this. The same seed, cases and bindings give the same order. */
  seed: number;
  repeat: number;
  bindings: ReplayBinding[];
  /** Present when a ceiling was set. */
  ceiling?: ReplayCeiling;
  cases: Array<{
    case: { file?: string; sha256?: string; engagement: string; node: string; step: string; run: string };
    /** The bindings in the order they were run, one list per repeat. */
    order: string[][];
    /** In the order run. */
    rows: ReplayRow[];
  }>;
}

export interface CompareOptions {
  /** Names this invocation; every run's id starts with it. */
  stamp: string;
  /** Where a run keeps its files, given the case and the run's id. */
  dirFor: (c: DispatchCase, id: string) => string;
  /** How often each case is run under each binding. Default 1. */
  repeat?: number;
  /** Seeds the order. Only read when more than one binding is named. */
  seed: number;
  /**
   * A ceiling in dollars over the whole comparison. A run is started only
   * when what is counted so far plus that run's own task limit stays within
   * it; the first that would not, and every run after it, is not started.
   */
  maxUsd?: number;
  contract?: string;
  keep?: boolean;
  pollMs?: number;
  log?: (line: string) => void;
  /** Called with each report as soon as its run ends, before the next begins. */
  onReport?: (report: ReplayReport, dir: string) => void | Promise<void>;
}

/** The adapter a binding runs a case on. Throws, with the reason, when there is none or it cannot replay. */
export type AdapterFor = (binding: ReplayBinding, c: DispatchCase) => { id: string; adapter: Adapter };

/** Why an adapter can or cannot be replayed on. Null: it can. */
export function cannotReplay(id: string, adapter: Adapter): string | null {
  if (adapter.info().detachedWorkspaces) return null;
  return (
    `the ${id} adapter does not declare \`detachedWorkspaces\`. A replay needs a workspace that is not a node's own: ` +
    `one cut under the replay's key at the exact commit the case stood at, that commands can run in before any task has, ` +
    `and that the task then runs in whatever node it speaks of (docs/extending.md, "An adapter a replay can run on")`
  );
}

const slug = (text: string) => text.replace(/[^A-Za-z0-9_]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "binding";

/**
 * Every case under every binding, `repeat` times. One run at a time, each in
 * its own workspace and branch. With more than one binding the order within
 * each repeat is drawn anew per case, so that no binding is always the one
 * that runs first, or last, or while the machine is busiest; the order used
 * is in the result.
 *
 * Every (case, binding) pair is resolved to an adapter before anything runs:
 * a binding that cannot be replayed stops the comparison before it spends.
 * A replay refused once under way (a commit that is gone) is a row that says
 * so, and the rest go on; a single plain replay throws, as it always did.
 *
 * With `maxUsd` the worst case is said first, and a first run whose own task
 * limit is over the ceiling is refused before anything starts. After that a
 * run starts only if what is counted so far plus its task limit stays within
 * the ceiling; the first that would not, and every run after it, is a row
 * that says the ceiling stopped it. What is counted is spend as reported. A
 * run that reports none is counted at its task limit, and the binding is
 * named as one the ceiling cannot be kept for. A case with no dollar limit
 * cannot be run under a ceiling at all.
 */
export async function replayCompare(
  steps: readonly StepSpec[],
  cases: ReadonlyArray<{ c: DispatchCase; file?: string; sha256?: string }>,
  bindings: readonly ReplayBinding[],
  adapterFor: AdapterFor,
  opts: CompareOptions,
): Promise<{ comparison: ReplayComparison; reports: ReplayReport[] }> {
  const repeat = opts.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("replay: --repeat takes a whole number, 1 or more");
  if (bindings.length === 0) throw new Error("replay: no binding to run under");
  const on = new Map<string, { id: string; adapter: Adapter }>();
  for (const [i, { c }] of cases.entries()) {
    for (const [j, b] of bindings.entries()) {
      const got = adapterFor(b, c);
      const no = cannotReplay(got.id, got.adapter);
      if (no) throw new Error(`replay: ${b.name === "as recorded" ? `the role "${c.role}"` : `the binding "${b.name}"`} cannot be replayed: ${no}`);
      on.set(`${i}:${j}`, got);
    }
  }
  const plain = bindings.length === 1 && repeat === 1;
  const rand = seeded(opts.seed);
  const reports: ReplayReport[] = [];
  const comparison: ReplayComparison = { at: new Date().toISOString(), seed: opts.seed, repeat, bindings: [...bindings], cases: [] };

  // The whole run is laid out before any of it starts: the order is the seed's, and the ceiling is judged against it.
  const plan: Array<{ i: number; j: number; n: number; entry: ReplayComparison["cases"][number] }> = [];
  for (const [i, { c, ...source }] of cases.entries()) {
    const entry: ReplayComparison["cases"][number] = { case: { ...source, engagement: c.engagement, node: c.node, step: c.step, run: c.run }, order: [], rows: [] };
    comparison.cases.push(entry);
    for (let n = 1; n <= repeat; n++) {
      const order = bindings.length > 1 ? shuffled(bindings.map((_, j) => j), rand) : [0];
      entry.order.push(order.map((j) => bindings[j]!.name));
      for (const j of order) plan.push({ i, j, n, entry });
    }
  }

  const usd = (n: number) => `$${n.toFixed(2)}`;
  const limitOf = (i: number) => cases[i]!.c.limits?.usd;
  let ceiling: ReplayCeiling | undefined;
  if (opts.maxUsd !== undefined) {
    if (!(opts.maxUsd > 0)) throw new Error("replay: --max-usd takes a number of dollars above zero");
    const open = cases.find(({ c }) => c.limits?.usd === undefined);
    if (open) throw new Error(`replay: the case of ${open.c.node}/${open.c.step} has no dollar limit of its own, so nothing bounds what one run of it spends and a ceiling of ${usd(opts.maxUsd)} cannot be kept`);
    const worstCaseUsd = plan.reduce((sum, r) => sum + limitOf(r.i)!, 0);
    ceiling = { maxUsd: opts.maxUsd, worstCaseUsd, countedUsd: 0, unreported: [], notStarted: 0 };
    comparison.ceiling = ceiling;
    opts.log?.(`worst case ${usd(worstCaseUsd)}: ${plan.length} run(s), each up to its case's task limit; ceiling ${usd(opts.maxUsd)}`);
    const first = plan[0]!;
    if (limitOf(first.i)! > opts.maxUsd) {
      const c = cases[first.i]!.c;
      throw new Error(`replay: the first run (${c.node}/${c.step}) may spend up to its task limit of ${usd(limitOf(first.i)!)}, which is over the ceiling of ${usd(opts.maxUsd)}; nothing was started`);
    }
  } else if (!plain) {
    const limits = plan.map((r) => limitOf(r.i));
    const known = limits.every((l) => l !== undefined);
    opts.log?.(
      known
        ? `worst case ${usd(limits.reduce<number>((sum, l) => sum + l!, 0))}: ${plan.length} run(s), each up to its case's task limit; no ceiling set (--max-usd)`
        : `${plan.length} run(s), and not every case has a dollar limit, so the worst case is not known; no ceiling set (--max-usd)`,
    );
  }

  let stopped: string | undefined;
  for (const { i, j, n, entry } of plan) {
    const { c, ...source } = cases[i]!;
    const b = bindings[j]!;
    const { id: adapterId, adapter } = on.get(`${i}:${j}`)!;
    const id = [opts.stamp, ...(cases.length > 1 ? [String(i + 1)] : []), ...(bindings.length > 1 ? [`b${j + 1}`, slug(b.name)] : []), ...(repeat > 1 ? [`r${n}`] : [])].join("-");
    const dir = opts.dirFor(c, id);
    // A binding that names an adapter and no model leaves the model to that adapter, not to the case.
    const model = b.model ?? (b.adapter ? null : undefined);
    const asked = b.model ?? (b.adapter ? undefined : c.model);
    const row: ReplayRow = { binding: b.name, adapter: adapterId, ...(asked ? { model: asked } : {}), repeat: n, passed: null, usd: null, turns: null, seconds: null, why: "" };
    entry.rows.push(row);
    const tag = `[${b.name}${repeat > 1 ? ` #${n}` : ""}]`;
    if (ceiling) {
      const limit = limitOf(i)!;
      if (!stopped && ceiling.countedUsd + limit > ceiling.maxUsd) {
        stopped = `the ceiling of ${usd(ceiling.maxUsd)} stopped it: ${usd(ceiling.countedUsd)} is counted so far and this run may spend up to ${usd(limit)}`;
        opts.log?.(`${tag} ${c.node}/${c.step}: not run: ${stopped}; no run after it is started`);
      }
      if (stopped) {
        Object.assign(row, { why: stopped, refused: true });
        ceiling.notStarted++;
        continue;
      }
    }
    // Not reported is not zero: the most the run was allowed is what it is taken to have spent.
    const countAtLimit = (what: string) => {
      if (!ceiling) return;
      ceiling.countedUsd += limitOf(i)!;
      if (ceiling.unreported.includes(b.name)) return;
      ceiling.unreported.push(b.name);
      opts.log?.(`${tag} ${what}, so the ceiling cannot be kept for this binding: each such run is counted at its task limit (${usd(limitOf(i)!)} here)`);
    };
    try {
      const report = await replayCase(
        adapter,
        steps,
        c,
        {
          id,
          dir,
          binding: { name: b.name, adapter: adapterId },
          repeat: n,
          ...(model !== undefined ? { model } : {}),
          ...(opts.contract ? { contract: opts.contract } : {}),
          ...(opts.keep ? { keep: true } : {}),
          ...(opts.pollMs !== undefined ? { pollMs: opts.pollMs } : {}),
          ...(opts.log ? { log: plain ? opts.log : (l: string) => opts.log!(`${tag} ${l}`) } : {}),
        },
        source,
      );
      const file = join(dir, "report.json");
      await mkdir(dir, { recursive: true });
      await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
      reports.push(report);
      const failing = report.checks.find((ch) => ch.exitCode !== 0);
      Object.assign(row, {
        passed: report.passed,
        usd: report.agent.usd ?? null,
        turns: report.agent.turns ?? null,
        seconds: report.agent.seconds,
        ...(failing ? { failed: `${failing.step}: ${failing.command}` } : report.passed === false ? { failed: report.why } : {}),
        why: report.why,
        report: file,
      });
      if (ceiling && report.agent.usd !== undefined) ceiling.countedUsd += report.agent.usd;
      else countAtLimit(`the ${adapterId} adapter reported no spend`);
      await opts.onReport?.(report, dir);
    } catch (err) {
      const message = (err as Error).message;
      // Replay's own refusals all come before an agent is started and cost nothing. Anything else may have come after.
      if (!message.startsWith("replay:")) countAtLimit(`the run ended in an error the ${adapterId} adapter raised, and what it spent is not known`);
      if (plain) throw err;
      Object.assign(row, { why: message, refused: true });
      opts.log?.(`${tag} ${c.node}/${c.step}: not run: ${message}`);
    }
  }
  return { comparison, reports };
}

/**
 * A case's runs as the rows of a table, in the order run. A figure the
 * adapter did not give reads "not reported", never 0.
 */
export function comparisonRows(rows: readonly ReplayRow[], repeat: number): Array<Record<string, string>> {
  const known = (v: number | null, show: (n: number) => string, r: ReplayRow) => (r.refused ? "" : v === null ? "not reported" : show(v));
  return rows.map((r) => ({
    binding: r.binding,
    ...(repeat > 1 ? { run: String(r.repeat) } : {}),
    passed: r.refused ? "not run" : r.passed === true ? "passed" : r.passed === false ? "FAILED" : "no verdict",
    spend: known(r.usd, (n) => `$${n.toFixed(2)}`, r),
    turns: known(r.turns, String, r),
    seconds: known(r.seconds, String, r),
    "first failure": r.refused ? r.why : (r.failed ?? ""),
  }));
}
