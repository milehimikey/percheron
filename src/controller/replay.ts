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
 *
 * One thing a replay changes on purpose is named there too: where the
 * recorded request names the node's branch or workspace, the replayed agent
 * is given the replay's own (`replayStandIns`). It is in `drift` because
 * `drift` is the list of ways this agent did not meet what the original met,
 * and a reader who finds it empty takes the two requests for the same.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { Adapter, TaskRef, TaskRequest, TaskResult, WorkspaceRef } from "../contracts/adapter.js";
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
  /** The binding this ran under, and which repeat of it. Only on a run of a comparison: a plain replay's report has neither. */
  binding?: { name: string; adapter: string };
  repeat?: number;
  case: { file?: string; sha256?: string; engagement: string; node: string; step: string; run: string; at: string };
  /** What ran, and whether it differs from what the case recorded. */
  contract: { ref: string; sha256: string; changed: boolean };
  model: { used?: string; recorded?: string; changed: boolean };
  /**
   * What the agent did not meet as the original did: what could not be put
   * back, and each place the node's branch or workspace was named and the
   * replay's own was given instead. Empty: the agent met what the original met.
   */
  drift: string[];
  /**
   * `usd` is absent when the adapter did not report it, or reported something
   * that is not a number of dollars. `turns` and `seconds` are only on a run
   * of a comparison; `seconds` is the adapter's figure, or the replay's own
   * clock from dispatch to exit.
   */
  agent: { exit: TaskResult["exit"]; usd?: number; turns?: number; seconds?: number; summary?: string; violations?: string[]; transcript?: string };
  /** The check steps the pipeline runs after this step, as far as they were run. */
  checks: ReplayCheck[];
  /**
   * What was not run, and why, each line starting with its step: a check step
   * as a whole (`lint: verify failed first`), and a single command of a step
   * whose earlier command failed (``verify: `em coverage --strict` was not
   * run: `./gradlew test` failed first``) or that needs a sign-off.
   */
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

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The engagement's own workspace, taken out of what a replayed agent is told.
 *
 * A case records the request as the node's agent got it, and that request
 * names the node's branch (the provider's `branch` fact) and can name the
 * node's workspace (a check's output kept as feedback holds its paths). A
 * replay works on another branch in another workspace. An agent told the
 * node's would be told to push to, check out or write in the engagement's
 * work, so every such name is replaced with the replay's before dispatch.
 *
 * The node's branch is the one the case stood on and the one its `branch`
 * fact names. The node's workspace is the location the case recorded; a case
 * written before that was recorded has none, and the directory beside the
 * replay's workspace under the node's key stands in for it, which is where a
 * worktree adapter keeps it. A branch is replaced where it stands as a name
 * of its own, not inside a longer one (`impl/n1` in `impl/n1-fix` is left).
 * A branch that is also the base is replaced only as the `branch` fact:
 * elsewhere the name means the base.
 */
export function replayStandIns(c: DispatchCase, ws: WorkspaceRef, branch: string): { swap: (text: string, fact?: string) => string; names: (text: string) => string[] } {
  const bases = new Set([c.workspace.base, c.context.facts["base"]]);
  const branches = [...new Set([c.workspace.branch, c.context.facts["branch"]])].filter((b): b is string => !!b && b !== branch);
  const locations = [...new Set([c.workspace.location, isAbsolute(ws.location) ? join(dirname(ws.location), c.node) : undefined])].filter((l): l is string => !!l && isAbsolute(l) && l !== ws.location);
  const path = (l: string) => new RegExp(`${escaped(l)}(?![\\w-]|\\.\\w)`, "g");
  const name = (b: string) => new RegExp(`(?<![\\w.-])${escaped(b)}(?![\\w/-]|\\.\\w)`, "g");
  const inText = branches.filter((b) => !bases.has(b));
  return {
    swap: (text, fact) => {
      if (fact === "branch" && branches.includes(text.trim())) return branch;
      let out = text;
      for (const l of locations) out = out.replace(path(l), ws.location);
      for (const b of inText) out = out.replace(name(b), branch);
      return out;
    },
    names: (text) => [...locations.filter((l) => path(l).test(text)).map((l) => `the node's workspace ${l}`), ...inText.filter((b) => name(b).test(text)).map((b) => `the node's branch ${b}`)],
  };
}

async function git(adapter: Adapter, ws: WorkspaceRef, args: string[]): Promise<string | null> {
  const res = await adapter.exec(ws, ["git", ...args]).catch(() => null);
  return res && res.exitCode === 0 ? res.stdout : null;
}

/** A figure an adapter reported, when it is one: a finite number, zero or more. Anything else is "not reported". */
const figure = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/**
 * A replay that went wrong once its agent had been dispatched. What the agent
 * spent is known only when it had exited (`usd`); a task still running was
 * cancelled. The workspace is kept, for whoever looks into it.
 */
export class ReplayRunError extends Error {
  constructor(
    /** The first line of what went wrong. */
    readonly what: string,
    readonly agentExited: boolean,
    readonly usd: number | undefined,
    readonly workspace: string,
  ) {
    super(`replay: the run went wrong after its agent was dispatched: ${what} (${agentExited ? "the agent had exited" : "the task was cancelled"}; the workspace is kept at ${workspace})`);
  }
}

export async function replayCase(
  adapter: Adapter,
  steps: readonly StepSpec[],
  c: DispatchCase,
  opts: ReplayOptions,
  source: { file?: string; sha256?: string } = {},
): Promise<ReplayReport> {
  return (await runReplay(adapter, steps, c, opts, source)).report;
}

/** A replay's report, and what a comparison reads beside it. */
interface ReplayRun {
  report: ReplayReport;
  turns?: number;
  seconds: number;
  /** What the adapter gave as spend when it was not a number of dollars. */
  unreadableSpend?: string;
}

async function runReplay(
  adapter: Adapter,
  steps: readonly StepSpec[],
  c: DispatchCase,
  opts: ReplayOptions,
  source: { file?: string; sha256?: string } = {},
): Promise<ReplayRun> {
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
    // The replayed agent is told the replay's branch and workspace wherever the recorded request named the node's.
    const standIns = replayStandIns(c, ws, branch);
    const swapped = (what: string, was: string, fact?: string): string => {
      const now = standIns.swap(was, fact);
      if (now === was) return was;
      // The `branch` fact of a node that works on its base is replaced whole, and is the one case `names` does not see.
      const named = standIns.names(was);
      const given = [...(named.some((n) => n.startsWith("the node's workspace")) ? [ws.location] : []), ...(named.length === 0 || named.some((n) => n.startsWith("the node's branch")) ? [branch] : [])];
      drift.push(`${what} named ${named.length ? named.join(" and ") : `the node's branch ${was.trim()}`}: the replayed agent is given the replay's own in its place (${given.join(", ")})`);
      return now;
    };
    const title = c.context.title ? swapped("the title", c.context.title) : undefined;
    const facts = Object.fromEntries(Object.entries(c.context.facts).map(([k, v]) => [k, swapped(`the fact \`${k}\``, v, k)]));
    const briefRefs = c.context.briefs.map((b) => swapped(`the brief ${b.ref}`, b.ref));
    for (const [i, brief] of c.context.briefs.entries()) {
      const now = await readAt(adapter, ws, briefRefs[i]!);
      if (now === null) drift.push(`the brief ${brief.ref} cannot be read now`);
      else if (brief.sha256 === null) drift.push(`the brief ${brief.ref} could not be read at the time and can be now`);
      else if (sha256(now) !== brief.sha256) drift.push(`the brief ${brief.ref} has changed since the case was written`);
      // A file the agent reads is not the replay's to rewrite: what it names is said, not changed.
      const named = now === null ? [] : standIns.names(now);
      if (named.length) drift.push(`the brief ${brief.ref} names ${named.join(" and ")} in its text, which a replay does not rewrite: the replayed agent can read it there`);
    }
    const inContract = standIns.names(contractText);
    if (inContract.length) drift.push(`the contract names ${inContract.join(" and ")} in its text, which a replay does not rewrite: the replayed agent can read it there`);

    const { checks, stoppedAt } = checksAfter(steps, c.step);
    const request: TaskRequest = {
      idempotencyKey: `replay:${opts.id}:${c.run}`,
      role: c.role,
      ...(model ? { model } : {}),
      contractRef,
      context: { key: c.node, ...(title ? { title } : {}), briefRefs, facts },
      ...(c.inputs ? { inputs: c.inputs } : {}),
      workspace: ws,
      ...(c.readOnly ? { readOnly: true } : {}),
      ...(c.blindTo?.length ? { blindTo: c.blindTo } : {}),
      produces: [...c.produces] as TaskRequest["produces"],
      ...(c.limits ? { limits: c.limits } : {}),
    };
    log(`${c.node}/${c.step}: replaying as ${c.role}${model ? ` on ${model}` : ""} at ${head.slice(0, 12)}`);
    // From here an agent may be running and spending: what goes wrong is no longer a refusal.
    let task: TaskRef | undefined;
    let result: TaskResult | undefined;
    try {
      const dispatched = Date.now();
      task = await adapter.createTask(request);
      const deadline = Date.now() + (c.limits?.timeoutMs ?? DEFAULT_TIMEOUT_MS) + 60_000;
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
      const seconds = Math.round((figure(result.spend.wallClockMs) ?? Date.now() - dispatched) / 1000);
      const spent = figure(result.spend.usd);
      const turns = figure(result.turns);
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
            const cmd = argv.map((a) => a.replaceAll("{key}", c.node).replaceAll("{base}", base));
            if (failed) {
              // The step stops at its first failing command: the ones after it are named, each with the one that stopped it.
              notRun.push(`${step.id}: \`${cmd.join(" ")}\` was not run: \`${failed.command}\` failed first`);
              continue;
            }
            if (argv.some((a) => a.includes("{signedBy}"))) {
              notRun.push(`${step.id}: \`${argv.join(" ")}\` needs a sign-off, and a replay has none`);
              continue;
            }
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
      const report: ReplayReport = {
        replay: opts.id,
        at: new Date().toISOString(),
        case: { ...source, engagement: c.engagement, node: c.node, step: c.step, run: c.run, at: c.at },
        contract: { ref: contractRef, sha256: sha256(contractText), changed: sha256(contractText) !== c.contract.sha256 },
        model: { ...(model ? { used: model } : {}), ...(c.model ? { recorded: c.model } : {}), changed: model !== c.model },
        drift,
        agent: {
          exit: result.exit,
          ...(spent !== undefined ? { usd: spent } : {}),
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
      return {
        report,
        ...(turns !== undefined ? { turns } : {}),
        seconds,
        ...(result.spend.usd !== undefined && spent === undefined ? { unreadableSpend: String(result.spend.usd) } : {}),
      };
    } catch (err) {
      kept = true;
      if (task && !result) await adapter.cancel(task).catch(() => {});
      const what = ((err as Error).message ?? String(err)).split("\n")[0]!.slice(0, 300);
      throw new ReplayRunError(what, !!result, result ? figure(result.spend.usd) : undefined, ws.location);
    }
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
  for (const [i, b] of out.entries()) {
    const earlier = out.slice(0, i).find((o) => o.name === b.name);
    if (!earlier) continue;
    if (earlier.adapter === b.adapter && earlier.model === b.model) throw new Error(`replay: "${b.name}" is named twice; to run a binding more than once use --repeat`);
    // `--model a --binding a`: a model on the role's adapter, and the adapter "a" on its default model.
    throw new Error(`replay: "${b.name}" is named both as a model (--model) and as an adapter (--binding), and their rows could not be told apart; name the adapter's model too: --binding ${b.name}/<model>`);
  }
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
  /** The report's `notRun`, when it names anything: the steps and commands a failure or a missing sign-off kept from running. */
  notRun?: string[];
  why: string;
  /** The run's own report. Absent when the replay was refused before it began. */
  report?: string;
  /** The replay was refused before an agent was dispatched (a commit that is gone, a patch that does not apply): `why` is the refusal. Nothing was spent. */
  refused?: true;
  /** The run was not started because of the ceiling: `why` says how it stood. */
  stopped?: true;
  /**
   * The run went wrong after its agent was dispatched: `why` is the first
   * line of the error. It may have spent; `usd` is set only when the agent
   * had exited and said. The workspace is kept.
   */
  errored?: true;
  /** Where an errored run's workspace was left. */
  workspace?: string;
}

/** What a comparison run under `--max-usd` did about it. */
export interface ReplayCeiling {
  maxUsd: number;
  /** Every run at its case's own task limit. */
  worstCaseUsd: number;
  /**
   * Spend as reported, with the task limit in place of a figure a run did not
   * report. The ceiling is held against this. Counted in tenths of a cent,
   * each figure rounded up.
   */
  countedUsd: number;
  /** Bindings with a run whose spend is not known: the ceiling cannot be kept for them, only the pessimistic reading of it. */
  unreported: string[];
  /** How many runs were not started because of the ceiling. */
  notStarted: number;
  /**
   * Present when what is counted went past the ceiling, and by how much. It
   * takes a run that spent more than its task limit; no run is started after it.
   */
  exceededByUsd?: number;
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

/** The largest seed taken: above it two seeds can give one order. */
export const MAX_SEED = 2 ** 31 - 1;

/**
 * Dollars in tenths of a cent, as a whole number, so that sums are exact
 * (0.1 + 0.1 + 0.1 is not 0.3 in floating point). What is spent or may be
 * spent rounds up; the ceiling rounds down.
 */
const millsUp = (dollars: number) => Math.ceil(Number((dollars * 1000).toFixed(6)));
const millsDown = (dollars: number) => Math.floor(Number((dollars * 1000).toFixed(6)));
const usd = (n: number) => `$${n.toFixed(2)}`;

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
 * so, and one that goes wrong after its agent was dispatched is a row that
 * says that; the rest go on. A single plain replay throws, as it always did.
 *
 * With `maxUsd` the ceiling fails closed. Refused before anything starts: a
 * case whose dollar limit is not a number above zero, a binding whose adapter
 * does not stop a task at its dollar limit (`guarantees.budgetUsd` below
 * "harness"), and a first run whose own limit is over the ceiling. After
 * that a run starts only if what is counted so far plus its task limit stays
 * within the ceiling; the first that would not, and every run after it, is a
 * row that says the ceiling stopped it. What is counted is spend as
 * reported. A run whose spend is not known (not reported, not a number, or
 * an error while the agent ran) is counted at its task limit, and the
 * binding is named as one the ceiling cannot be kept for. If what is counted
 * still passes the ceiling, which takes a run that spent more than its
 * limit, that is said and nothing more is started.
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
  if (!Number.isInteger(opts.seed) || opts.seed < 0 || opts.seed > MAX_SEED) throw new Error(`replay: --seed takes a whole number from 0 to ${MAX_SEED}`);
  if (bindings.length === 0) throw new Error("replay: no binding to run under");
  if (opts.maxUsd !== undefined && !(Number.isFinite(opts.maxUsd) && opts.maxUsd > 0)) throw new Error("replay: --max-usd takes a number of dollars above zero");

  // A case's own dollar limit, read as written: a case is a file, and a file can say anything.
  const limits: Array<number | undefined> = [];
  for (const { c } of cases) {
    const raw = (c.limits as { usd?: unknown } | null | undefined)?.usd;
    const where = `the case of ${c.node}/${c.step}`;
    if (raw !== undefined && !(typeof raw === "number" && Number.isFinite(raw) && raw >= 0)) throw new Error(`replay: ${where} gives its dollar limit as ${JSON.stringify(raw) ?? String(raw)}, which is not a number of dollars`);
    if (opts.maxUsd !== undefined && raw === undefined) throw new Error(`replay: ${where} has no dollar limit of its own, so nothing bounds what one run of it spends and a ceiling of ${usd(opts.maxUsd)} cannot be kept`);
    if (opts.maxUsd !== undefined && raw === 0) throw new Error(`replay: ${where} has a dollar limit of zero, which bounds nothing an agent could do; a ceiling of ${usd(opts.maxUsd)} needs a limit above zero on every case`);
    limits.push(raw as number | undefined);
  }

  const on = new Map<string, { id: string; adapter: Adapter }>();
  for (const [i, { c }] of cases.entries()) {
    for (const [j, b] of bindings.entries()) {
      const got = adapterFor(b, c);
      const who = b.name === "as recorded" ? `the role "${c.role}"` : `the binding "${b.name}"`;
      const no = cannotReplay(got.id, got.adapter);
      if (no) throw new Error(`replay: ${who} cannot be replayed: ${no}`);
      const held = got.adapter.info().guarantees.budgetUsd;
      if (opts.maxUsd !== undefined && held !== "harness") {
        throw new Error(
          `replay: --max-usd cannot be kept for ${who}: the ${got.id} adapter ${held === "sweep" ? "checks a task's dollar limit only after the task has ended" : "does not keep a task's dollar limit at all"}, ` +
            `and the ceiling rests on no run spending more than its task limit. Nothing was started`,
        );
      }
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

  const worst = limits.every((l) => l !== undefined) ? plan.reduce((sum, r) => sum + millsUp(limits[r.i]!), 0) / 1000 : undefined;
  let ceiling: ReplayCeiling | undefined;
  const max = opts.maxUsd === undefined ? 0 : millsDown(opts.maxUsd);
  let counted = 0;
  if (opts.maxUsd !== undefined) {
    ceiling = { maxUsd: opts.maxUsd, worstCaseUsd: worst!, countedUsd: 0, unreported: [], notStarted: 0 };
    comparison.ceiling = ceiling;
    opts.log?.(`worst case ${usd(worst!)}: ${plan.length} run(s), each up to its case's task limit; ceiling ${usd(opts.maxUsd)}`);
    const first = plan[0]!;
    if (millsUp(limits[first.i]!) > max) {
      const c = cases[first.i]!.c;
      throw new Error(`replay: the first run (${c.node}/${c.step}) may spend up to its task limit of ${usd(limits[first.i]!)}, which is over the ceiling of ${usd(opts.maxUsd)}; nothing was started`);
    }
  } else if (!plain) {
    opts.log?.(
      worst !== undefined
        ? `worst case ${usd(worst)}: ${plan.length} run(s), each up to its case's task limit; no ceiling set (--max-usd)`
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
    const limit = ceiling ? millsUp(limits[i]!) : 0;
    if (ceiling) {
      if (!stopped && counted + limit > max) {
        stopped = `the ceiling of ${usd(ceiling.maxUsd)} stopped it: ${usd(counted / 1000)} is counted so far and this run may spend up to ${usd(limit / 1000)}`;
        opts.log?.(`${tag} ${c.node}/${c.step}: not run: ${stopped}; no run after it is started`);
      }
      if (stopped) {
        Object.assign(row, { why: stopped, stopped: true });
        ceiling.notStarted++;
        continue;
      }
    }
    /** What a run is taken to have spent, known or not, and whether that took the total past the ceiling. */
    const count = (spent: number | undefined, unknown: string) => {
      if (!ceiling) return;
      if (spent !== undefined) {
        counted += millsUp(spent);
      } else {
        // Not known is not zero: the most the run was allowed is what it is taken to have spent.
        counted += limit;
        if (!ceiling.unreported.includes(b.name)) {
          ceiling.unreported.push(b.name);
          opts.log?.(`${tag} ${unknown}, so the ceiling cannot be kept for this binding: each such run is counted at its task limit (${usd(limit / 1000)} here)`);
        }
      }
      ceiling.countedUsd = counted / 1000;
      if (counted > max && !stopped) {
        ceiling.exceededByUsd = (counted - max) / 1000;
        stopped = `the ceiling of ${usd(ceiling.maxUsd)} was passed: ${usd(counted / 1000)} is counted, after a run that spent more than its task limit of ${usd(limit / 1000)}`;
        opts.log?.(`${tag} THE CEILING WAS PASSED: ${usd(counted / 1000)} is counted against a ceiling of ${usd(ceiling.maxUsd)}. This run spent more than its task limit of ${usd(limit / 1000)}. No further run is started`);
      }
    };
    try {
      const ran = await runReplay(
        adapter,
        steps,
        c,
        {
          id,
          dir,
          ...(model !== undefined ? { model } : {}),
          ...(opts.contract ? { contract: opts.contract } : {}),
          ...(opts.keep ? { keep: true } : {}),
          ...(opts.pollMs !== undefined ? { pollMs: opts.pollMs } : {}),
          ...(opts.log ? { log: plain ? opts.log : (l: string) => opts.log!(`${tag} ${l}`) } : {}),
        },
        source,
      );
      // A plain replay's report is what it always was. A run of a comparison also says what it ran under and what it took.
      const report: ReplayReport = plain
        ? ran.report
        : {
            ...ran.report,
            binding: { name: b.name, adapter: adapterId },
            repeat: n,
            agent: { ...ran.report.agent, ...(ran.turns !== undefined ? { turns: ran.turns } : {}), seconds: ran.seconds },
          };
      const file = join(dir, "report.json");
      await mkdir(dir, { recursive: true });
      await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
      reports.push(report);
      const failing = report.checks.find((ch) => ch.exitCode !== 0);
      Object.assign(row, {
        passed: report.passed,
        usd: report.agent.usd ?? null,
        turns: ran.turns ?? null,
        seconds: ran.seconds,
        ...(failing ? { failed: `${failing.step}: ${failing.command}` } : report.passed === false ? { failed: report.why } : {}),
        ...(report.notRun.length ? { notRun: report.notRun } : {}),
        why: report.why,
        report: file,
      });
      if (ran.unreadableSpend !== undefined) opts.log?.(`${tag} the ${adapterId} adapter gave its spend as ${ran.unreadableSpend}, which is not a number of dollars: it is read as not reported`);
      count(report.agent.usd, ran.unreadableSpend !== undefined ? `the ${adapterId} adapter's spend could not be read` : `the ${adapterId} adapter reported no spend`);
      await opts.onReport?.(report, dir);
    } catch (err) {
      if (err instanceof ReplayRunError) {
        // The agent was dispatched: it may have spent, whatever came after.
        count(err.usd, `the run went wrong while its agent was running, and what it spent is not known`);
        Object.assign(row, { why: err.what, errored: true, usd: err.usd ?? null, workspace: err.workspace });
        opts.log?.(`${tag} ${c.node}/${c.step}: ERRORED after the agent was dispatched: ${err.what} (${err.agentExited ? "the agent had exited" : "the task was cancelled"}; workspace kept at ${err.workspace})`);
        if (plain) throw err;
        continue;
      }
      if (plain) throw err;
      // Refused before an agent was dispatched: nothing was spent.
      Object.assign(row, { why: (err as Error).message, refused: true });
      opts.log?.(`${tag} ${c.node}/${c.step}: not run: ${(err as Error).message}`);
    }
  }
  return { comparison, reports };
}

/**
 * A case's runs as the rows of a table, in the order run. A figure the
 * adapter did not give reads "not reported", never 0. A run that was refused
 * or that the ceiling stopped is "not run"; one that went wrong after its
 * agent was dispatched is "errored", and may have spent.
 */
export function comparisonRows(rows: readonly ReplayRow[], repeat: number): Array<Record<string, string>> {
  const unrun = (r: ReplayRow) => !!(r.refused || r.stopped);
  const known = (v: number | null, show: (n: number) => string, r: ReplayRow) => (unrun(r) ? "" : v === null ? "not reported" : show(v));
  return rows.map((r) => ({
    binding: r.binding,
    ...(repeat > 1 ? { run: String(r.repeat) } : {}),
    passed: unrun(r) ? "not run" : r.errored ? "errored" : r.passed === true ? "passed" : r.passed === false ? "FAILED" : "no verdict",
    spend: known(r.usd, (n) => `$${n.toFixed(2)}`, r),
    turns: known(r.turns, String, r),
    seconds: known(r.seconds, String, r),
    "first failure": unrun(r) || r.errored ? r.why : `${r.failed ?? ""}${r.failed && r.notRun?.length ? ` (${r.notRun.length} not run after it)` : ""}`,
  }));
}
