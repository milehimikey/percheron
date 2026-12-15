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
  /** A model to try in place of the one the case recorded. */
  model?: string;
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
  case: { file?: string; sha256?: string; engagement: string; node: string; step: string; run: string; at: string };
  /** What ran, and whether it differs from what the case recorded. */
  contract: { ref: string; sha256: string; changed: boolean };
  model: { used?: string; recorded?: string; changed: boolean };
  /** What could not be put back as it was. Empty: the agent met what the original met. */
  drift: string[];
  agent: { exit: TaskResult["exit"]; usd?: number; summary?: string; violations?: string[]; transcript?: string };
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
  const model = opts.model ?? c.model;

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
      case: { ...source, engagement: c.engagement, node: c.node, step: c.step, run: c.run, at: c.at },
      contract: { ref: contractRef, sha256: sha256(contractText), changed: sha256(contractText) !== c.contract.sha256 },
      model: { ...(model ? { used: model } : {}), ...(c.model ? { recorded: c.model } : {}), changed: model !== c.model },
      drift,
      agent: {
        exit: result.exit,
        ...(result.spend.usd !== undefined ? { usd: result.spend.usd } : {}),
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
