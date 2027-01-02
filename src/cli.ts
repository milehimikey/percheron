#!/usr/bin/env node
/**
 * percheron CLI (v0.2):
 *
 *   percheron <command> <engagement.yaml> [words and flags]
 *
 * The commands, with the flags and words each accepts and its usage line,
 * are declared in `commands.ts`; `percheron` with no command prints them.
 * Every command line is held to its command's declaration by `parseArgs`
 * (`args.ts`) before the command does anything: an unknown flag, a flag
 * without its value, a value given twice to a flag that takes one, a value
 * given to a switch, a number that is not one and two flags that do not go
 * together are each refused, exit 2. A value is `--flag value` or
 * `--flag=value`; one that looks like a flag (one or two dashes, then a
 * letter) needs the second form.
 *
 * validate: static spec validation — ok/issues with severity, exact field path
 *   and the fixing action. Exit 0 ok (warnings allowed), 1 errors, 2 usage.
 * run: wire provider/adapters/observers from the spec and drive the controller
 *   until settled (every node terminal, or only parked gates remain). Resumable:
 *   rerun with the same spec and the same ledger continues. `--plan` derives
 *   and prints the graph without dispatching; `--once` runs a single tick.
 * status: the ledger's per-node view plus the settle summary.
 * report: the scorecard. What the work cost, how often it was sent back, what
 *   it waited on and how often a person acted, per group and in total.
 * findings: what reviewing steps found, by class, and the spec lines and rules
 *   cited on more than one node: what a check or a contract line would answer once.
 * decisions: the review queue. Decisions agents recorded, the ones awaiting a
 *   ruling first, ordered by how hard they are to undo.
 * rule: confirm a decision, overrule it with another of its options, or confirm
 *   it with an exception. An overrule reopens the nodes that consumed the old
 *   choice and no others; `--dry-run` lists them and changes nothing.
 * stop: end the running controller for this spec and nothing else. Agents are
 *   detached and keep running; a running check is re-run on resume.
 */

import { readFile } from "node:fs/promises";
import { flakyTests } from "./controller/flakes.js";
import { formatMs, scorecard, type Rollup } from "./controller/scorecard.js";
import { findingsReport } from "./controller/findings.js";
import { traceConfig, traceModule, traceOf } from "./controller/trace.js";
import { checkBasis, isStale, type BasisCheck } from "./controller/basis.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { filedCases, type DispatchCase } from "./controller/cases.js";
import { comparisonRows, replayCompare, replayLine, type ReplayBinding } from "./controller/replay.js";
import { replayArgs } from "./controller/replay-args.js";
import { ArgsUsage, parseArgs } from "./args.js";
import { COMMANDS, USAGE, type CommandName } from "./commands.js";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { formatIssues, loadSpecFile, validateSpecFile } from "./controller/spec-loader.js";
import { formatRoleGuarantees } from "./controller/guarantees.js";
import { formatRows, graphAsk, graphQuestions } from "./graph.js";
import { selftestPlan, selftestReport, type SelftestPlan } from "./selftest.js";
import type { LedgerEventRecord, NodePipelineState } from "./contracts/ledger.js";
import type { EngagementSpec } from "./controller/spec.js";
import { existsSync } from "node:fs";
import { controllerAtWork, controllerFilePath, controllerFiles, liveClaims, readPidFile, removePidFile, stopPid, writeControllerFile, writePidFile } from "./pidfile.js";
import { buildRuntime, type Runtime } from "./run.js";
import { FileLedger } from "./controller/file-ledger.js";
import { heldMessage, releaseAllLocks } from "./controller/ledger-lock.js";
import { parseReviewFile, reviewTemplate } from "./controller/review-file.js";

/**
 * Run the pipeline self-test for this spec: its own adapters, roles, models
 * and concurrency, a trivial node through every step kind. Real agents run,
 * so it spends a little and, with an adapter that pushes, leaves branches.
 * Exit 0 when every node got through every step.
 */
async function selftest(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.selftest, args);
  // The spec is built twice and the first build changes directory: a relative path is settled here, once.
  const file = resolve(a.words[0]!);
  const quiet = () => {};
  // The real engagement is read once for where its work starts from.
  const real = await buildRuntime(file, { log: quiet });
  const graph = await real.controller.plan().catch(() => undefined);
  const base = a.text("--base") ?? graph?.nodes.map((n) => n.meta["base"]).find((b) => !!b) ?? "main";
  const count = a.number("--nodes");
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  let plan: SelftestPlan | undefined;
  const rt = await buildRuntime(file, {
    rewrite: (spec) => (plan = selftestPlan(spec, { stamp, base, ...(count !== undefined ? { nodes: count } : {}) })),
  });
  if (!plan) throw new Error("selftest: the spec could not be rewritten");
  process.stderr.write(`[percheron] self-test ${rt.spec.name}: ${plan.branches.length} node(s) from ${base}, ledger ${rt.ledgerPath}\n`);
  await rt.controller.plan();
  const summary = await rt.controller.runUntilSettled({ pollMs: a.number("--poll-ms") ?? 5000, maxTicks: 2000 });
  const { nodes, events } = await rt.ledger.load();
  const results = selftestReport(rt.spec, nodes, events);
  process.stdout.write(
    formatRows(
      results.map((r) => ({
        step: r.step,
        kind: r.kind,
        role: r.role ?? "",
        result: r.failed ? "FAILED" : r.notReached ? "not reached" : "ok",
        nodes: `${r.passed}/${r.passed + r.failed + r.notReached}`,
        problem: r.problem ?? "",
      })),
      160,
    ),
  );
  if (plan.skipped.length) {
    process.stdout.write("\nnot exercised:\n");
    for (const sk of plan.skipped) process.stdout.write(`  ${sk.step}: ${sk.why}\n`);
  }
  const spend = nodes.reduce((a, n) => a + (n.spend.usd ?? 0), 0);
  process.stdout.write(`\nbranches used (delete them on the remote when done): ${plan.branches.join(", ")}\n`);
  const ok = summary.done.length === plan.branches.length;
  process.stdout.write(`\n${ok ? "self-test passed" : "SELF-TEST FAILED"}: ${summary.done.length}/${plan.branches.length} node(s) through every step, spend $${spend.toFixed(2)}, engagement ${rt.spec.name}\n`);
  return ok ? 0 : 1;
}

/**
 * Ask the graph a named question about this engagement. It reads the spec for
 * the ledger service's address and the engagement's name and starts nothing:
 * no adapters, no provider, so it needs none of their credentials.
 */
async function graph(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.graph, args);
  const [file, question] = a.words as [string, string?];
  // With no question the questions are listed, as a table: a flag would have nothing to act on.
  const idle = ["--node", "--class"].find((f) => a.text(f) !== undefined) ?? (a.has("--json") ? "--json" : undefined);
  if (!question && idle) throw new ArgsUsage(`${idle} is given and no question is: with no question the questions are listed, and ${idle} would do nothing`);
  const { spec } = await loadSpecFile(file);
  if (!spec.ledger?.remote) {
    process.stderr.write("percheron: graph: this engagement keeps its ledger in a file; the graph is kept by the ledger service (`ledger.remote`)\n");
    return 2;
  }
  if (!question) {
    const questions = await graphQuestions(spec.ledger.remote);
    process.stdout.write(formatRows(questions.map((q) => ({ question: q.name, needs: q.needs.map((n) => `--${n}`).join(" "), about: q.about })), 140));
    return 0;
  }
  const values: Record<string, string> = {};
  for (const name of ["--node", "--class"]) {
    const v = a.text(name);
    if (v) values[name.slice(2)] = v;
  }
  const answer = await graphAsk(spec.ledger.remote, spec.name, question, values);
  if (a.has("--json")) {
    process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(formatRows(answer.rows));
  if (answer.position !== null && answer.head !== null && answer.position < answer.head) {
    process.stderr.write(`percheron: graph: the graph is ${answer.head - answer.position} event(s) behind the ledger; this answer may be out of date\n`);
  }
  return 0;
}

async function validate(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.validate, args);
  const file = a.words[0]!;
  const v = await validateSpecFile(file);
  if (a.has("--json")) {
    const { spec: _spec, ...report } = v;
    process.stdout.write(JSON.stringify({ file, ...report }, null, 2) + "\n");
  } else {
    const errors = v.issues.filter((i) => i.severity === "error").length;
    const warnings = v.issues.length - errors;
    process.stdout.write(
      `${v.ok ? "ok" : "FAILED"}: ${file}, ${errors} error(s), ${warnings} warning(s)` +
        (v.spec ? ` · ${v.spec.name} · ${v.spec.pipeline.steps.length} step(s), entry ${v.spec.pipeline.entry}` : "") +
        "\n" +
        (v.issues.length ? formatIssues(v.issues) + "\n" : "") +
        (v.guarantees ? `guarantees per role (* = the spec depends on it):\n${formatRoleGuarantees(v.guarantees)}\n` : ""),
    );
  }
  return v.ok ? 0 : 1;
}

async function run(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.run, args);
  const file = a.words[0]!;
  const pollMs = a.number("--poll-ms") ?? 5000;
  const maxTicks = a.number("--max-ticks") ?? 100000;
  const rt = await buildRuntime(file);
  for (const w of rt.warnings) process.stderr.write(`[percheron] spec warning ${w.path}: ${w.message}\n`);
  process.stderr.write(`[percheron] ${rt.spec.name}: repo ${rt.repoRoot}, ledger ${rt.ledgerPath}\n`);
  const graph = await rt.controller.plan();
  if (a.has("--plan")) {
    for (const n of [...graph.nodes].sort((a, b) => (a.orderingHint ?? 0) - (b.orderingHint ?? 0))) {
      process.stdout.write(
        `L${n.orderingHint ?? "?"}  ${n.key.padEnd(26)} deps=[${n.dependsOn.join(",")}]` +
          `${n.meta["held"] ? ` HELD(${n.meta["held"]})` : ""}${n.meta["state"] ? ` state=${n.meta["state"]}` : ""}\n`,
      );
    }
    return 0;
  }
  if (a.has("--once")) {
    // One tick is a writer like any other: with a ledger in a file it does not run beside a controller.
    if (!rt.spec.ledger && (await refusedWhileRunning(rt, "run --once", file))) return 1;
    const progressed = await rt.controller.tick();
    const s = await rt.controller.summary();
    process.stdout.write(JSON.stringify({ progressed, ...s }, null, 2) + "\n");
    return 0;
  }
  // A ledger in a file has one writer, and its lock is what keeps it so.
  // A remote ledger keeps controllers apart itself, by their claims: nothing
  // is refused, and the file is only how `stop` finds this process.
  const remote = !!rt.spec.ledger;
  const pidPath = remote ? controllerFilePath(rt.stateDir, rt.spec.name) : pidFile(rt.stateDir, rt.spec.name);
  if (remote) {
    await writeControllerFile(pidPath);
  } else {
    // The lock is what keeps a second writer out; the pid file is how `stop` and `status` find this process.
    if (rt.ledger instanceof FileLedger) {
      const res = await rt.ledger.hold("run");
      if (!res.ok) {
        process.stderr.write(`percheron: ${rt.spec.name}: ${heldMessage(res.holder, res.path, res.stuck)}${res.holder?.what === "run" && !res.stuck ? "; `percheron stop` it first" : ""}\n`);
        return 1;
      }
    }
    const other = await readPidFile(pidPath);
    if (other !== null) {
      process.stderr.write(`percheron: a controller for ${rt.spec.name} is already running (pid ${other}); \`percheron stop\` it first\n`);
      return 1;
    }
    await writePidFile(pidPath, process.pid);
  }
  // `percheron stop` / Ctrl-C: end our own check commands, leave the agents,
  // exit. The ledger is already up to date; resume picks everything back up.
  const stop = (signal: string) => {
    process.stderr.write(`[percheron] ${signal}: stopping the controller; agents keep running, checks re-run on resume\n`);
    void rt.controller.shutdown().finally(() => removePidFile(pidPath).finally(() => process.exit(0)));
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));
  try {
    const summary = await rt.controller.runUntilSettled({ pollMs, maxTicks });
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    return summary.escalated.length ? 1 : 0;
  } finally {
    await removePidFile(pidPath);
  }
}

function pidFile(stateDir: string, name: string): string {
  return join(stateDir, `controller-${name}.pid`);
}

/**
 * The commands that change a node from outside a run are refused while a
 * controller, or another such command, is at work on the engagement. True
 * when `what` was refused; the reason has been printed.
 *
 * With a ledger in a file this takes the ledger's lock, and the process keeps
 * it until it ends: taking it is one step, so a `run` cannot start between
 * the question and the write. With a remote ledger it is a look at who is at
 * work, and the ledger's own conditional writes are what keep writers apart.
 */
async function refusedWhileRunning(rt: Runtime, what: string, specFile?: string): Promise<boolean> {
  const remote = !!rt.spec.ledger;
  if (rt.ledger instanceof FileLedger) {
    const res = await rt.ledger.hold(what);
    if (!res.ok) {
      const stop = res.holder?.what === "run" && !res.stuck ? ` \`percheron stop${specFile ? ` ${specFile}` : ""}\` it first, then run this again.` : res.stuck ? "" : " Run this again when it has finished.";
      process.stderr.write(`percheron: ${what} refused: ${rt.spec.name}: ${heldMessage(res.holder, res.path, res.stuck)}.${stop}\n`);
      return true;
    }
  }
  const busy = await controllerAtWork(rt.stateDir, rt.spec.name, remote ? { remote, events: (await rt.ledger.load()).events } : { remote });
  if (busy === null) return false;
  process.stderr.write(
    `percheron: ${what} refused: ${rt.spec.name} has ${busy}. \`percheron stop${specFile ? ` ${specFile}` : ""}\` it first, then run this again` +
      (remote ? "; a controller that was killed holds its nodes for up to a minute more" : "") +
      "\n",
  );
  return true;
}

async function stop(args: string[]): Promise<number> {
  const file = parseArgs(COMMANDS.stop, args).words[0]!;
  const rt = await buildRuntime(file, { log: () => {} });
  if (rt.spec.ledger) return stopShared(rt);
  const pidPath = pidFile(rt.stateDir, rt.spec.name);
  const pid = await readPidFile(pidPath);
  if (pid === null) {
    process.stdout.write(`${rt.spec.name}: no controller running\n`);
    return 0;
  }
  const outcome = await stopPid(pid);
  if (outcome === "stopped") {
    await removePidFile(pidPath);
    process.stdout.write(`${rt.spec.name}: controller ${pid} stopped; agents keep running, resume with \`percheron run\`\n`);
    return 0;
  }
  process.stderr.write(`${rt.spec.name}: controller ${pid} did not exit within 15s; it may be mid-write. Try again, then \`kill ${pid}\`\n`);
  return 1;
}

/**
 * Stop on a remote ledger: every controller of this engagement that runs on
 * this host is signalled. One in another container cannot be reached from
 * here; it is named with the host it gave, which for a container is the name
 * `docker stop` takes.
 */
async function stopShared(rt: Runtime): Promise<number> {
  const found = await controllerFiles(rt.stateDir, rt.spec.name);
  const here = found.filter((c) => c.here && c.pid !== process.pid);
  const elsewhere = found.filter((c) => !c.here);
  let code = 0;
  for (const c of here) {
    if ((await stopPid(c.pid)) === "stopped") {
      await removePidFile(c.path);
      process.stdout.write(`${rt.spec.name}: controller ${c.pid} stopped; agents keep running, resume with \`percheron run\`\n`);
    } else {
      process.stderr.write(`${rt.spec.name}: controller ${c.pid} did not exit within 15s; it may be mid-write. Try again, then \`kill ${c.pid}\`\n`);
      code = 1;
    }
  }
  for (const c of elsewhere) {
    process.stderr.write(`${rt.spec.name}: a controller left a file from host ${c.host}, which is not this one, so it cannot be stopped from here. If it is a container, \`docker stop ${c.host}\`; if it is gone, delete ${c.path}\n`);
  }
  if (here.length === 0 && elsewhere.length === 0) {
    const holding = liveClaims((await rt.ledger.load()).events);
    process.stdout.write(
      holding.length
        ? `${rt.spec.name}: no controller on this host; the ledger shows ${holding.length} holding nodes (${holding.map((h) => h.controller).join(", ")}), running somewhere else\n`
        : `${rt.spec.name}: no controller running\n`,
    );
  }
  return elsewhere.length && here.length === 0 ? 1 : code;
}

/**
 * Whether a controller is at work, for the status line. With a ledger in a
 * file that is the pid file. With a remote ledger it is the claims on the
 * ledger, which hold across machines and containers; a controller that is
 * running with nothing to do holds none, and is seen only on its own host.
 */
async function controllerNote(rt: Runtime, events: Parameters<typeof liveClaims>[0]): Promise<string> {
  if (!rt.spec.ledger) {
    const pid = await readPidFile(pidFile(rt.stateDir, rt.spec.name));
    return `controller ${pid === null ? "not running" : `running (pid ${pid})`}`;
  }
  const holding = liveClaims(events);
  if (holding.length) return `${holding.length} controller(s) holding nodes (${holding.map((h) => `${h.controller}: ${h.nodes.length}`).join(", ")})`;
  const here = (await controllerFiles(rt.stateDir, rt.spec.name)).filter((c) => c.here);
  return here.length ? `${here.length} controller(s) running on this host, holding no node` : "no controller holding a node";
}

async function status(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.status, args);
  const file = a.words[0]!;
  const rt = await buildRuntime(file, { log: () => {} });
  await rt.controller.plan();
  const summary = await rt.controller.summary();
  const loaded = await rt.ledger.load();
  const nodes: NodePipelineState[] = loaded.nodes;
  const flaky = flakyTests(loaded.events);
  const upstream = await rt.controller.upstreamStatus();
  if (a.has("--json")) {
    const controllers = rt.spec.ledger ? liveClaims(loaded.events) : [];
    process.stdout.write(JSON.stringify({ summary, nodes, ...(controllers.length ? { controllers } : {}), ...(upstream.length ? { upstream } : {}), ...(flaky.length ? { flaky } : {}) }, null, 2) + "\n");
    return 0;
  }
  const spend = nodes.reduce((a, n) => a + (n.spend.usd ?? 0), 0);
  const controller = await controllerNote(rt, loaded.events);
  process.stdout.write(`${rt.spec.name}: done ${summary.done.length} · parked ${summary.parked.length} · pending ${summary.pending.length} · escalated ${summary.escalated.length} · spend $${spend.toFixed(2)} · ${controller}\n`);
  for (const n of nodes.sort((a, b) => a.nodeKey.localeCompare(b.nodeKey))) {
    const where = n.terminal ? `${n.terminal.toUpperCase()}${n.terminal === "escalated" && n.escalatedAt ? `@${n.escalatedAt}` : ""}` : n.parked ? `parked@${n.parked.gateStepId}` : `${n.stepId ?? "-"}${n.activeTask || n.groupTasks ? " (running)" : ""}`;
    const edges = Object.entries(n.rounds ?? {}).map(([e, c]) => `${e}:${c}`).join(" ");
    process.stdout.write(`  ${n.nodeKey.padEnd(26)} ${where.padEnd(22)} round ${n.round}${edges ? ` [${edges}]` : ""} hops ${n.hops} $${(n.spend.usd ?? 0).toFixed(2)}\n`);
  }
  for (const u of upstream) {
    process.stdout.write(`builds on ${u.engagement}: ${u.settled}/${u.nodes} node(s) finished · ${u.decisions} decision(s) standing, ${u.unruled} without a ruling\n`);
    for (const w of u.waiting) process.stdout.write(`  ${w.nodeKey.padEnd(26)} waiting: ${w.why.join("; ")}\n`);
  }
  if (flaky.length) {
    process.stdout.write(`flaky tests (failed, then passed when run again unchanged):\n`);
    for (const f of flaky) process.stdout.write(`  ${f.test}  ${f.times}x, in ${f.nodes.join(", ")}${f.evidence ? `  ${f.evidence}` : ""}\n`);
  }
  return 0;
}

/**
 * The scorecard for this engagement. Reads the ledger and starts nothing. The
 * groups come from the graph as the provider derives it now; when the provider
 * cannot be asked, from the graph the ledger last recorded.
 */
async function report(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.report, args);
  const file = a.words[0]!;
  const rt = await buildRuntime(file, { log: () => {} });
  const { nodes: states, events } = await rt.ledger.load();
  let graphNodes: Array<{ key: string; group?: string }>;
  try {
    graphNodes = (await rt.controller.plan()).nodes;
  } catch (err) {
    const recorded = events.map((e) => e.event).filter((e) => e.kind === "graph-derived").at(-1);
    graphNodes = recorded?.nodes ?? [];
    process.stderr.write(`percheron: report: the provider could not derive the graph (${(err as Error).message.split("\n")[0]}); using the graph the ledger last recorded\n`);
  }
  const selfClearingGates = new Set(rt.spec.pipeline.steps.flatMap((s) => (s.kind === "human" && s.acceptance.observer === "decisions-ruled" ? [s.id] : [])));
  const card = scorecard({ events, states, nodes: graphNodes, selfClearingGates });
  if (a.has("--json")) {
    process.stdout.write(JSON.stringify(card, null, 2) + "\n");
    return 0;
  }
  const usd = (v: number | null): string => (v === null ? "n/a" : `$${v.toFixed(2)}`);
  const pct = (v: number | null): string => (v === null ? "n/a" : `${Math.round(v * 100)}%`);
  const per = (v: number | null): string => (v === null ? "n/a" : v.toFixed(1));
  const row = (r: Rollup) => ({
    group: r.name,
    nodes: r.nodes,
    done: r.done,
    "first pass": pct(r.firstPassRate),
    "sent back": r.sentBack,
    reruns: r.reruns,
    spend: usd(r.usd),
    "per done": usd(r.usdPerDone),
    rework: usd(r.reworkUsd),
    lead: formatMs(r.medianLeadMs),
    "gate wait": formatMs(r.gateWaitMs),
    "acts planned": r.plannedTouches,
    unplanned: r.unplannedTouches,
    "done per gate": per(r.nodesPerAssessment),
    escalations: r.escalations,
  });
  const t = card.total;
  const out = (text: string) => process.stdout.write(text);
  out(`${rt.spec.name}: ${t.done} of ${t.nodes} node(s) done · ${t.escalated} escalated · spend ${usd(t.usd)}\n\n`);
  out(`quality    first pass ${pct(t.firstPassRate)} of done · sent back ${t.sentBack} time(s) within a pass · ${t.reruns} rerun(s) from the start · ${t.runsNotDone} of ${t.runs} agent run(s) did not end done\n`);
  const found = findingsReport(events);
  if (found.passes) {
    const f = found.total;
    out(`findings   ${f.blocker} blocker · ${f.major} major · ${f.minor} minor · ${f.modelGap} model-gap, over ${found.passes} review pass(es), ${found.clean} of them clean (\`percheron findings\` has them by class)\n`);
  }
  out(`flow       lead time ${formatMs(t.medianLeadMs)} (median, first dispatch to done) · added up over every node: agents ${formatMs(t.agentMs)}, checks ${formatMs(t.checkMs)}, waiting at gates ${formatMs(t.gateWaitMs)}\n`);
  out(`cost       ${usd(t.usdPerDone)} per node done · rework ${usd(t.reworkUsd)} (${pct(t.usd ? t.reworkUsd / t.usd : null)} of spend)\n`);
  out(`autonomy   a person acted ${t.plannedTouches} time(s) as the pipeline asks and ${t.unplannedTouches} time(s) besides · ${per(t.nodesPerAssessment)} node(s) done per gate cleared\n`);
  out(`decisions  ${card.decisions.ruled} ruled, ${card.decisions.overruled} overruled (${pct(card.decisions.overruleRate)}) · ${card.decisions.unruled} without a ruling · ${card.decisions.noWrongIf} that do not say what would prove them wrong\n`);
  out(`machinery  ${t.escalations} escalation(s) · ${t.flakes} flaky check run(s)\n`);
  if (card.groups.length) out(`\nby group\n${formatRows(card.groups.map(row), 40)}`);
  if (card.roles.length) {
    out(`\nby role\n${formatRows(card.roles.map((r) => ({ role: r.role, model: r.model ?? "", runs: r.runs, "not done": r.notDone, spend: usd(r.usd), "mean time": formatMs(r.meanMs) })), 40)}`);
  }
  if (card.measures.length) {
    const num = (v: number): string => (Number.isInteger(v) ? String(v) : v.toFixed(2));
    out(`\nmeasured by checks (the latest value from each node)\n${formatRows(card.measures.map((m) => ({ measure: m.measure, nodes: m.nodes, mean: num(m.mean), min: num(m.min), max: num(m.max), lowest: m.lowest })), 50)}`);
  }
  if (a.has("--nodes")) {
    out(
      `\nby node\n${formatRows(
        card.nodes.map((n) => ({
          node: n.node,
          group: n.group ?? "",
          state: n.state,
          "first pass": n.firstPass === null ? "" : n.firstPass ? "yes" : "no",
          "sent back": n.sentBack,
          reruns: n.reruns,
          "not done at": Object.entries(n.notDoneBy).map(([step, times]) => `${step}:${times}`).join(" "),
          spend: usd(n.usd),
          rework: usd(n.reworkUsd),
          lead: n.leadMs === null ? "" : formatMs(n.leadMs),
          "gate wait": formatMs(n.gateWaitMs),
          acts: `${n.touches.gates + n.touches.rulings}+${n.touches.reopens + n.touches.rejects + n.touches.overrules}`,
        })),
        40,
      )}`,
    );
  }
  return 0;
}

/**
 * What the engagement's reviewing steps found. Reads the ledger and starts
 * nothing: no provider, no adapter. The sentences are not here; each finding's
 * file and line are on its `found` event.
 */
/**
 * The ledger as `model/Node.tla` reads it. Checking it against the model is
 * the model checker's work (`model/check.sh trace <spec>`); this only writes
 * what it is given.
 */
async function trace(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.trace, args);
  const file = a.words[0]!;
  // `--ledger <file>` reads that file ledger under the spec's pipeline, in place of the engagement's own:
  // a copy of a ledger, or one kept as a fixture. Only the spec is loaded then: no provider, no adapter.
  const path = a.text("--ledger");
  // Settled before the runtime is built: building it changes directory to the spec's, and `--out` is the caller's path.
  const out = a.text("--out");
  const dir = out === undefined ? undefined : resolve(out);
  let spec: EngagementSpec;
  let records: LedgerEventRecord[];
  if (path !== undefined) {
    if (!existsSync(path)) {
      process.stderr.write(`percheron: trace: there is no ledger at ${path}\n`);
      return 2;
    }
    spec = (await loadSpecFile(file)).spec;
    records = (await new FileLedger(resolve(path)).load()).events;
  } else {
    const rt = await buildRuntime(file, { log: () => {} });
    spec = rt.spec;
    records = (await rt.ledger.load()).events;
  }
  const t = traceOf(spec, records);
  if (dir !== undefined) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "TraceRun.tla"), traceModule(t));
    await writeFile(join(dir, "TraceRun.cfg"), traceConfig(TRACE_PROPERTIES));
    await writeFile(join(dir, "TraceRun.events.json"), JSON.stringify({ events: t.events.map(({ deps: _deps, ...e }) => e), unfollowed: t.respec?.unfollowed ?? [], respecAt: t.respec?.seq ?? null }));
  }
  if (a.has("--json")) {
    process.stdout.write(JSON.stringify(t, null, 2) + "\n");
    return 0;
  }
  const count = (k: string) => t.events.filter((e) => e.k === k).length;
  process.stdout.write(
    `${t.engagement}: ${t.events.length} event(s) about ${t.nodes.length} node(s) on their way through ${t.steps.join(" -> ")}\n` +
      `  ${["dispatched", "exited", "check", "gate-parked", "gate-cleared", "gate-rejected", "escalated", "reopened", "put-back"].map((k) => `${k} ${count(k)}`).join(" · ")}\n` +
      (t.respec
        ? `  the pipeline was changed at ledger event ${t.respec.seq} (${t.respec.at}): the trace begins there, and ${t.respec.unfollowed.length} node(s) that had already started are not followed until they are sent back to the beginning\n`
        : "") +
      (t.foreign.length
        ? `  ${t.foreign.length} event(s) name a step this pipeline does not have (${[...new Set(t.foreign.map((f) => f.step))].join(", ")}): the spec was changed after they were written, and the model will stop at the first, event ${t.foreign[0]!.seq}\n`
        : "") +
      (dir !== undefined ? `  written to ${dir}\n` : "  to check it against the model: model/check.sh trace <engagement.yaml>\n"),
  );
  return 0;
}

/** The properties of Node.tla a recorded ledger is held to. */
const TRACE_PROPERTIES = ["TypeOK", "BoundedRounds", "BoundedHops", "BoundedWork", "ComesToRest", "IrreversibleBehindGate"];

async function findings(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.findings, args);
  const file = a.words[0]!;
  const rt = await buildRuntime(file, { log: () => {} });
  const { events } = await rt.ledger.load();
  const r = findingsReport(events);
  if (a.has("--json")) {
    process.stdout.write(JSON.stringify(r, null, 2) + "\n");
    return 0;
  }
  const out = (text: string) => process.stdout.write(text);
  const t = r.total;
  if (!r.passes) out(`${rt.spec.name}: no findings on record (a ledger written before findings were recorded has none)\n`);
  else out(`${rt.spec.name}: ${t.findings} finding(s) over ${r.passes} review pass(es), ${r.clean} of them clean · ${t.blocker} blocker · ${t.major} major · ${t.minor} minor · ${t.modelGap} model-gap · ${t.resolved} answered as resolved · ${t.dropped} dropped\n`);
  if (r.classes.length) {
    out(`\nby class (passes failed: review passes in which the class had a blocker or a major)\n`);
    out(
      formatRows(
        r.classes.map((c) => ({
          class: c.class,
          findings: c.findings,
          "passes failed": c.failedPasses,
          blocker: c.blocker,
          major: c.major,
          minor: c.minor,
          "model-gap": c.modelGap,
          nodes: c.nodes.length,
          "raised again": c.raisedAgain,
          "found by": Object.entries(c.bySteps).map(([step, n]) => `${step}:${n}`).join(" "),
        })),
        60,
      ),
    );
  }
  if (r.recurring.length) {
    out(`\ncited on more than one node (a check or a contract line would answer each of these once)\n`);
    out(formatRows(r.recurring.map((c) => ({ against: c.against, class: c.class, nodes: c.nodes.length, times: c.times, where: c.nodes.join(", ") })), 70));
  }
  if (r.dropped.length) {
    out(`\ndropped (not counted above)\n`);
    out(formatRows(r.dropped.map((d) => ({ node: d.node, step: d.step, why: d.why })), 110));
  }
  if (r.notes.length) {
    out(`\nwhat people wrote when they sent work back (each is a correction no reviewing step made)\n`);
    out(formatRows(r.notes.map((n) => ({ at: n.at.slice(0, 16).replace("T", " "), node: n.node, how: n.kind, note: n.note })), 110));
  }
  return 0;
}

/** The dispatches the ledger has a case for. Reads the ledger and starts nothing. */
async function cases(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.cases, args);
  const file = a.words[0]!;
  const rt = await buildRuntime(file, { log: () => {} });
  const node = a.text("--node");
  const { events } = await rt.ledger.load();
  const found = filedCases(events).filter((c) => (!node || c.node === node) && (!a.has("--escalated") || c.escalatedLater));
  if (a.has("--json")) {
    process.stdout.write(`${JSON.stringify(found, null, 2)}\n`);
  } else if (a.has("--paths")) {
    for (const c of found) process.stdout.write(`${c.ref}\n`);
  } else if (found.length === 0) {
    process.stdout.write(`${rt.spec.name}: no cases on record\n`);
  } else {
    process.stdout.write(formatRows(found.map((c) => ({ node: c.node, step: c.step, round: `g${c.generation ?? 0}r${c.round ?? 0}`, at: c.at.slice(0, 19), model: c.model ?? "", escalated: c.escalatedLater ? "later" : "", case: c.ref })), 200));
  }
  return 0;
}

/**
 * Run recorded dispatches again, one after another: each case under each
 * binding named, `--repeat` times. Exit 0 when none failed (a replay with
 * nothing to check is not a failure); 1 when one failed, was refused, went
 * wrong or was stopped by the ceiling, or the ceiling was passed; 2 when the
 * command line cannot be read, before anything is built or run.
 */
async function replay(args: string[]): Promise<number> {
  const parsed = replayArgs(args);
  const { bindings, repeat, maxUsd, json } = parsed;
  // Settled before the runtime is built: building it changes directory.
  const caseFiles = parsed.cases.map((f) => resolve(f));
  const contractFile = parsed.contract ? resolve(parsed.contract) : undefined;
  const seed = parsed.seed ?? Math.floor(Math.random() * 2 ** 31);
  const rt = await buildRuntime(parsed.spec, { log: () => {}, alsoAdapters: bindings.flatMap((b) => (b.adapter ? [b.adapter] : [])) });
  const cases: Array<{ c: DispatchCase; file: string; sha256: string }> = [];
  for (const caseFile of caseFiles) {
    const text = await readFile(caseFile, "utf8");
    const c = JSON.parse(text) as DispatchCase;
    if (!c.caseVersion || !c.node || !c.step || !c.workspace) throw new Error(`replay: ${caseFile} is not a case file`);
    if (c.engagement !== rt.spec.name) process.stderr.write(`[percheron] replay: ${caseFile} is a case of ${c.engagement}; replaying it on ${rt.spec.name}'s pipeline\n`);
    cases.push({ c, file: caseFile, sha256: createHash("sha256").update(text).digest("hex") });
  }
  const adapterFor = (b: ReplayBinding, c: DispatchCase) => {
    const role = rt.spec.roles[c.role];
    if (!role) throw new Error(`replay: the spec binds no role "${c.role}", which this case ran as`);
    const id = b.adapter ?? role.adapter;
    const adapter = rt.adapters[id];
    if (!adapter) throw new Error(`replay: no adapter "${id}" was built for ${b.adapter ? `the binding "${b.name}"` : `the role "${c.role}"`}`);
    return { id, adapter };
  };
  const plain = bindings.length === 1 && repeat === 1;
  const stamp = await replayStamp(join(rt.stateDir, "replays"));
  const { comparison, reports } = await replayCompare(rt.spec.pipeline.steps, cases, bindings, adapterFor, {
    stamp,
    dirFor: (c, id) => join(rt.stateDir, "replays", `${c.node}-${c.step}-${id}`),
    repeat,
    seed,
    ...(maxUsd !== undefined ? { maxUsd } : {}),
    ...(contractFile ? { contract: contractFile } : {}),
    ...(parsed.keep ? { keep: true } : {}),
    log: (l) => process.stderr.write(`[percheron] replay ${l}\n`),
    onReport: (report, dir) => {
      if (json) return;
      const out = (l: string) => (plain ? process.stdout : process.stderr).write(`${l}\n`);
      out(replayLine(report));
      for (const d of report.drift) out(`  not as it was: ${d}`);
      for (const ch of report.checks) out(`  ${ch.exitCode === 0 ? "ok    " : "FAILED"} ${ch.step}: ${ch.command} (${ch.seconds}s)`);
      for (const n of report.notRun) out(`  not run ${n}`);
      out(`  report ${join(dir, "report.json")}\n  branch ${report.workspace.branch}${report.workspace.location ? `, workspace kept at ${report.workspace.location}` : ", workspace removed"}`);
    },
  });
  const kept = comparison.ceiling;
  const failed = comparison.cases.some((c) => c.rows.some((r) => r.passed === false || r.refused || r.stopped || r.errored)) || kept?.exceededByUsd !== undefined;
  const ceilingLines = kept
    ? [
        `ceiling $${kept.maxUsd.toFixed(2)}: $${kept.countedUsd.toFixed(2)} counted, worst case was $${kept.worstCaseUsd.toFixed(2)}${kept.notStarted ? `; ${kept.notStarted} run(s) NOT STARTED` : ""}`,
        ...(kept.exceededByUsd !== undefined ? [`THE CEILING WAS PASSED by $${kept.exceededByUsd.toFixed(2)}: a run spent more than its task limit. No run was started after it`] : []),
        ...(kept.unreported.length ? [`the ceiling could not be kept for ${kept.unreported.join(", ")}: what a run spent was not known, so each such run was counted at its task limit`] : []),
      ]
    : [];
  // One case as recorded, or under one other model, once: what it always printed.
  if (plain) {
    for (const l of ceilingLines) process.stderr.write(`[percheron] replay ${l}\n`);
    if (json) process.stdout.write(`${JSON.stringify(reports, null, 2)}\n`);
    return failed ? 1 : 0;
  }
  const comparisonFile = join(rt.stateDir, "replays", `comparison-${stamp}.json`);
  await mkdir(join(rt.stateDir, "replays"), { recursive: true });
  await writeFile(comparisonFile, `${JSON.stringify(comparison, null, 2)}\n`);
  if (json) {
    process.stdout.write(`${JSON.stringify(comparison, null, 2)}\n`);
    return failed ? 1 : 0;
  }
  for (const c of comparison.cases) {
    process.stdout.write(`\n${c.case.node}/${c.case.step}  (${c.case.file ?? c.case.run})\n`);
    process.stdout.write(formatRows(comparisonRows(c.rows, repeat), 120));
    if (bindings.length > 1) process.stdout.write(`order run: ${c.order.map((o, i) => `${repeat > 1 ? `${i + 1}: ` : ""}${o.join(", ")}`).join("; ")}\n`);
  }
  process.stdout.write(`\nseconds are the agent's run, without the checks. ${bindings.length > 1 ? `seed ${seed}. ` : ""}comparison ${comparisonFile}\n`);
  for (const l of ceilingLines) process.stdout.write(`${l}\n`);
  return failed ? 1 : 0;
}

/**
 * The name of one `replay` invocation: the second it began in, which no other
 * invocation on this state directory has. Every run's id, branch, workspace
 * and task key start with it, and an adapter hands back the finished task of
 * a key it has seen. So two invocations with one name would be one run: the
 * second would start no agent and judge a workspace nothing had worked in.
 *
 * The second is taken by making a directory of that name, which only one
 * process can do. One that finds it taken waits for the next second.
 */
async function replayStamp(replaysDir: string): Promise<string> {
  const taken = join(replaysDir, ".stamps");
  await mkdir(taken, { recursive: true });
  for (;;) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const mine = await mkdir(join(taken, stamp)).then(() => true, (err: NodeJS.ErrnoException) => {
      if (err.code === "EEXIST") return false;
      throw err;
    });
    if (mine) return stamp;
    await new Promise((r) => setTimeout(r, 1000 - (Date.now() % 1000) + 5));
  }
}

/** A node named twice on one command line is a slip: the second is another node misnamed, or the first pasted again. */
function refuseTwice(command: string, nodes: string[]): void {
  const twice = nodes.find((n, i) => nodes.indexOf(n) !== i);
  if (twice !== undefined) throw new ArgsUsage(`${command} is given the node "${twice}" twice`);
}

async function reopen(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.reopen, args);
  const [file, ...nodes] = a.words as [string, ...string[]];
  const reason = a.text("--reason")!;
  refuseTwice("reopen", nodes);
  const rt = await buildRuntime(file);
  if (await refusedWhileRunning(rt, "reopen", file)) return 1;
  const feedback = a.has("--clear-feedback") ? null : a.text("--feedback");
  const by = a.text("--by");
  const done = await rt.controller.reopenMany(nodes, reason, {
    ...(feedback === undefined ? {} : { feedback }),
    ...(by ? { by } : {}),
    ...(a.has("--update-base") ? { updateBase: true } : {}),
    ...(a.has("--done") ? { done: true } : {}),
  });
  process.stdout.write(`${rt.spec.name}: reopened ${done.length} node(s): ${done.join(", ")}; \`percheron run\` starts them again\n`);
  return 0;
}

async function retry(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.retry, args);
  const [file, node] = a.words as [string, string];
  const reason = a.text("--reason")!;
  const rt = await buildRuntime(file);
  if (await refusedWhileRunning(rt, "retry", file)) return 1;
  const from = a.text("--at");
  const at = await rt.controller.retry(node, reason, a.text("--by"), from ? { at: from } : {});
  process.stdout.write(`${rt.spec.name}: ${node} is back at ${at}; \`percheron run\` continues from there\n`);
  return 0;
}

async function reject(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.reject, args);
  const [file, node] = a.words as [string, string];
  const reason = a.text("--reason")!;
  const rt = await buildRuntime(file);
  if (await refusedWhileRunning(rt, "reject", file)) return 1;
  const feedback = a.text("--feedback");
  await rt.controller.rejectGate(node, reason, feedback === undefined ? {} : { feedback });
  // Say where the node went: `reject` reads as "send back", and the usual route is `escalate`.
  const after = (await rt.ledger.load()).nodes.find((n) => n.nodeKey === node);
  process.stdout.write(
    after?.terminal === "escalated"
      ? `${rt.spec.name}: ${node} is escalated: this gate's \`failed\` route is \`escalate\`, so nothing reruns yet.${feedback === undefined ? "" : " Your note is kept."} ` +
        `Send it back with \`percheron reopen ${file} ${node} --reason "<why>"\`${feedback === undefined ? ' --feedback "<note>"' : " (the note goes with it)"}\n`
      : `${rt.spec.name}: ${node} was sent back to ${after?.stepId ?? "the pipeline"}; \`percheron run\` continues from there\n`,
  );
  return 0;
}

async function accept(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.accept, args);
  const [file, ...named] = a.words as [string, ...string[]];
  const by = a.text("--by")!;
  const note = a.text("--note");
  if (named.length === 0 && !a.has("--all")) throw new ArgsUsage("accept needs the nodes to sign off, or --all for every node that is waiting");
  if (named.length && a.has("--all")) throw new ArgsUsage(`accept takes nodes or --all, not both ("${named[0]}" and --all are given)`);
  refuseTwice("accept", named);
  const rt = await buildRuntime(file);
  if (await refusedWhileRunning(rt, "accept", file)) return 1;
  const waiting = await rt.controller.awaitingSignOff();
  const keys = a.has("--all") ? waiting.map((w) => w.nodeKey) : named;
  if (keys.length === 0) {
    process.stdout.write(`${rt.spec.name}: nothing is waiting for a sign-off\n`);
    return 0;
  }
  const done = await rt.controller.acceptGates(keys, by, note ? { note } : {});
  process.stdout.write(`${rt.spec.name}: ${by} signed off ${done.length} node(s): ${done.join(", ")}\nresume with \`percheron run ${file}\`\n`);
  return 0;
}

const git = promisify(execFile);

/** What git said when it failed, in one line. */
function gitSaid(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  return (e.stderr?.trim() || e.message || String(err)).split("\n")[0]!.slice(0, 300);
}

/**
 * A reader of files as a node's work has them now: on the node's branch while
 * that is ahead of the checkout, and in the checkout once the branch has been
 * merged or is gone. Nothing is checked out; `git show` reads the text.
 *
 * Git runs in `repoRoot`, the repository the engagement works on, and never in
 * the directory the command was typed in or the spec's: a spec can sit beside
 * the clone it names (`adapters.<id>.repoRoot`).
 *
 * Null is "the repository has no such file there", and only that. Anything
 * else git could not do (no repository at `repoRoot`, a ref it cannot read)
 * is thrown: a file that could not be looked for is not a file that is gone.
 */
function readerFor(repoRoot: string, branch: string | undefined): (path: string) => Promise<string | null> {
  const run = (args: string[]) => git("git", args, { cwd: repoRoot, maxBuffer: 32 * 1024 * 1024 });
  /** A question git answers with its exit code: 0 yes, 1 no. Anything else is git failing. */
  const asks = (args: string[]) =>
    run(args).then(
      () => true,
      (err: { code?: unknown }) => {
        if (err.code === 1) return false;
        throw new Error(`git ${args[0]} failed in ${repoRoot}: ${gitSaid(err)}`);
      },
    );
  let ref: Promise<string> | undefined;
  const settle = async (): Promise<string> => {
    for (const name of branch ? [branch, `origin/${branch}`] : []) {
      if (!(await asks(["rev-parse", "--quiet", "--verify", `${name}^{commit}`]))) continue;
      return (await asks(["merge-base", "--is-ancestor", name, "HEAD"])) ? "HEAD" : name;
    }
    return "HEAD";
  };
  const texts = new Map<string, Promise<string | null>>();
  const read = async (path: string): Promise<string | null> => {
    const at = await (ref ??= settle());
    // `ls-tree` lists nothing for a path the commit does not have, and fails only when it could not look.
    const listed = await run(["ls-tree", "--full-tree", "--name-only", at, "--", path]).catch((err) => {
      throw new Error(`git ls-tree failed in ${repoRoot}: ${gitSaid(err)}`);
    });
    if (!listed.stdout.trim()) return null;
    return run(["show", `${at}:${path}`]).then(
      (r) => r.stdout,
      (err) => {
        throw new Error(`git show ${at}:${path} failed in ${repoRoot}: ${gitSaid(err)}`);
      },
    );
  };
  return (path) => {
    if (!texts.has(path)) texts.set(path, read(path));
    return texts.get(path)!;
  };
}

async function decisions(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.decisions, args);
  const file = a.words[0]!;
  const rt = await buildRuntime(file, { log: () => {} });
  await rt.controller.plan();
  const listed = await rt.controller.decisions();
  // How each decision's cited lines stand now. A superseded decision is nobody's to revisit.
  const branches = new Map((await rt.ledger.load()).nodes.map((n) => [n.nodeKey, n.refs["branch"]]));
  const readers = new Map<string, ReturnType<typeof readerFor>>();
  const all: Array<(typeof listed)[number] & { basisNow: BasisCheck[]; stale: boolean }> = [];
  for (const d of listed) {
    if (!readers.has(d.originNode)) readers.set(d.originNode, readerFor(rt.repoRoot, branches.get(d.originNode)));
    const basisNow = d.status === "superseded" ? [] : await checkBasis(d.record, readers.get(d.originNode)!);
    all.push({ ...d, basisNow, stale: isStale(basisNow) });
  }
  const waitingNow = all.filter((d) => d.status === "in-force" && !d.orphaned);
  const staleNow = all.filter((d) => d.stale);
  const shown = a.has("--stale") ? staleNow : a.has("--all") ? all : waitingNow;
  // A basis that could not be read is an error, said once per cause, and the command does not exit 0 on it.
  const unread = all.flatMap((d) => d.basisNow.filter((b) => b.standing === "unread"));
  for (const why of new Set(unread.map((b) => b.error ?? "no reason given"))) {
    const cites = unread.filter((b) => (b.error ?? "no reason given") === why).length;
    process.stderr.write(`percheron: decisions: ${cites} cited basis line(s) could not be read, so nothing is said about whether they changed: ${why}\n`);
  }
  const code = unread.length ? 1 : 0;
  if (a.has("--json")) {
    process.stdout.write(JSON.stringify(shown, null, 2) + "\n");
    return code;
  }
  if (a.has("--template")) {
    process.stdout.write(reviewTemplate(rt.spec.name, waitingNow));
    return 0;
  }
  const orphaned = all.filter((d) => d.orphaned).length;
  process.stdout.write(`${rt.spec.name}: ${waitingNow.length} decision(s) awaiting a ruling, ${all.length} on the ledger${orphaned ? `, ${orphaned} from nodes no longer in the plan` : ""}${staleNow.length ? ` · ${staleNow.length} whose cited basis has changed since it was made (--stale)` : ""}\n`);
  for (const d of shown) {
    const r = d.record;
    process.stdout.write(
      `\n${r.ref.id}  v${r.ref.version}  [${d.status}${d.orphaned ? ", node no longer in the plan" : ""}]\n` +
        `  class ${r.class} · ${r.reversibility} to undo · confidence ${r.confidence} · consumed by ${d.consumers} node(s) · made at ${d.originNode}/${d.originStep}\n` +
        `  Q: ${r.question}\n` +
        r.options.map((o) => `  ${o.id === r.choice ? "*" : " "} ${o.id}: ${o.text}`).join("\n") +
        `\n  basis: ${r.basis.map((b) => b.cite).join("; ")}\n` +
        (r.wrongIf ? `  wrong if: ${r.wrongIf}\n` : "") +
        d.basisNow
          .filter((b) => b.standing !== "holds")
          .map((b) => `  basis ${b.cite}: ${b.standing === "moved" ? "the line is now elsewhere in the file, unchanged" : b.standing === "gone" ? "the file is no longer there" : b.standing === "unread" ? `could not be read (${b.error ?? "no reason given"})` : "the line no longer reads as it did when this was decided"}\n`)
          .join("") +
        d.rulings.map((u) => `  ruled ${u.outcome} by ${u.ruledBy.id}${u.reason ? `: ${u.reason}` : ""}\n`).join(""),
    );
  }
  return code;
}

type RuleInputs = Parameters<Runtime["controller"]["ruleMany"]>[0];
type RuleResult = Awaited<ReturnType<Runtime["controller"]["ruleMany"]>>;

/**
 * Rule on decisions wherever they live. A decision made in an earlier
 * engagement is ruled on in that engagement's ledger, so the person reviewing
 * a later stage does not have to know which stage made it. Every ruling is
 * checked in every engagement before any is written.
 */
async function ruleAcross(rt: Runtime, inputs: RuleInputs, dryRun: boolean): Promise<Array<{ engagement: string; specFile?: string; res: RuleResult }> | null> {
  const groups = new Map<string, RuleInputs>();
  for (const input of inputs) {
    const owner = rt.upstream.find((u) => input.decision.startsWith(`${u.engagement}/`))?.engagement ?? rt.spec.name;
    groups.set(owner, [...(groups.get(owner) ?? []), input]);
  }
  const targets: Array<{ engagement: string; specFile?: string; controller: Runtime["controller"]; dir: string; inputs: RuleInputs; rt: Runtime }> = [];
  for (const [engagement, group] of groups) {
    const up = rt.upstream.find((u) => u.engagement === engagement);
    if (!up) targets.push({ engagement, controller: rt.controller, dir: rt.specDir, inputs: group, rt });
    else {
      const urt = await buildRuntime(up.specFile);
      targets.push({ engagement, specFile: up.specFile, controller: urt.controller, dir: urt.specDir, inputs: group, rt: urt });
    }
  }
  // Every engagement a ruling lands in is asked before any is written, so a refusal records nothing.
  if (!dryRun) {
    let refused = false;
    for (const t of targets) refused = (await refusedWhileRunning(t.rt, "rule", t.specFile)) || refused;
    if (refused) return null;
  }
  const out: Array<{ engagement: string; specFile?: string; res: RuleResult }> = [];
  for (const pass of dryRun ? [true] : [true, false]) {
    for (const t of targets) {
      process.chdir(t.dir); // each engagement's provider resolves paths from its own spec directory
      const res = await t.controller.ruleMany(t.inputs, { dryRun: pass });
      if (pass === dryRun) out.push({ engagement: t.engagement, ...(t.specFile ? { specFile: t.specFile } : {}), res });
    }
  }
  process.chdir(rt.specDir);
  return out;
}

async function ruleBatch(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS["rule-batch"], args);
  const [file, review] = a.words as [string, string];
  const { inputs, skipped, problems } = parseReviewFile(await readFile(review, "utf8"));
  if (problems.length) {
    process.stderr.write(`percheron: ${review}: ${problems.length} problem(s), nothing recorded\n${problems.map((p) => `  ${p}`).join("\n")}\n`);
    return 1;
  }
  if (inputs.length === 0) {
    process.stdout.write(`${review}: no rulings filled in (${skipped} left empty)\n`);
    return 0;
  }
  const dryRun = a.has("--dry-run");
  const rt = await buildRuntime(file);
  const results = await ruleAcross(rt, inputs, dryRun);
  if (results === null) return 1;
  const all = results.flatMap((r) => r.res.rulings);
  const count = (o: string) => all.filter((r) => r.outcome === o).length;
  process.stdout.write(
    `${dryRun ? "would record" : "recorded"} ${all.length} ruling(s): confirm ${count("confirm")}, exception ${count("confirm-with-exception")}, overrule ${count("overrule")}; ${skipped} left empty\n`,
  );
  for (const { engagement, specFile, res } of results) reportReopened(engagement, specFile, res, dryRun);
  return 0;
}

function reportReopened(engagement: string, specFile: string | undefined, res: RuleResult, dryRun: boolean): void {
  process.stdout.write(
    `${engagement}: ${res.rulings.length} ruling(s), ${dryRun ? "would reopen" : "reopened"} ${res.reopened.length} node(s)` +
      (res.reopened.length ? `: consumed an overruled decision [${res.direct.join(", ")}]${res.downstream.length ? `, downstream [${res.downstream.join(", ")}]` : ""}` : "") +
      "\n" +
      (specFile && res.reopened.length && !dryRun
        ? `  ${engagement} is an earlier engagement: run \`percheron run ${specFile}\` to redo that work; this engagement picks the change up when it is settled\n`
        : ""),
  );
}

async function rule(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.rule, args);
  const [file, id] = a.words as [string, string];
  const replacementChoice = a.text("--overrule");
  const replacementText = a.text("--overrule-with");
  const overruling = replacementChoice !== undefined || replacementText !== undefined;
  // More than one of them is refused by the declaration; none is refused here.
  if (!a.has("--confirm") && !overruling && !a.has("--except")) throw new ArgsUsage('rule needs one of --confirm, --overrule <option-id>, --overrule-with "<your own option>" and --except');
  const reason = a.text("--reason");
  const by = a.text("--by");
  const dryRun = a.has("--dry-run");
  const rt = await buildRuntime(file);
  const results = await ruleAcross(
    rt,
    [{
      decision: id,
      outcome: a.has("--confirm") ? "confirm" : overruling ? "overrule" : "confirm-with-exception",
      ...(replacementChoice ? { replacementChoice } : {}),
      ...(replacementText ? { replacementText } : {}),
      ...(a.has("--class-wide") ? { effect: "class-in-scope" as const } : {}),
      ...(reason ? { reason } : {}),
      ...(by ? { by } : {}),
    }],
    dryRun,
  );
  if (results === null) return 1;
  const { engagement, specFile, res } = results[0]!;
  process.stdout.write(`${dryRun ? "would record" : "recorded"} ${res.rulings[0]!.outcome} on ${id}\n`);
  if (res.rulings[0]!.outcome === "overrule") reportReopened(engagement, specFile, res, dryRun);
  return 0;
}

async function precedents(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS.precedents, args);
  const file = a.words[0]!;
  const rt = await buildRuntime(file, { log: () => {} });
  await rt.controller.plan();
  const res = await rt.controller.precedents();
  if (a.has("--json")) {
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(`${rt.spec.name}: ${res.precedents.length} precedent(s) in force\n`);
  for (const p of res.precedents) process.stdout.write(`\n${p.ref.id}  [${p.authority}]  class ${p.class}\n  ${p.statement}\n`);
  process.stdout.write(`\nrulings per decision class (overrule rate = overrules / ruled; exceptions are not overrules)\n`);
  for (const r of res.rates) {
    const rate = r.overruleRate === null ? "   n/a" : `${(r.overruleRate * 100).toFixed(0).padStart(5)}%`;
    process.stdout.write(`  ${r.class.padEnd(20)} ${String(r.decisions).padStart(3)} decision(s) · confirm ${r.confirm} · exception ${r.exception} · overrule ${r.overrule} · filed under a rule ${r.byRule} · unruled ${r.unruled} · rate ${rate}\n`);
  }
  return 0;
}

async function precedentAdd(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS["precedent-add"], args);
  const file = a.words[0]!;
  const cls = a.text("--class")!;
  const text = a.text("--text")!;
  const from = a.all("--from");
  const by = a.text("--by");
  const rt = await buildRuntime(file);
  if (await refusedWhileRunning(rt, "precedent-add", file)) return 1;
  const rule = await rt.controller.addStandingRule({ class: cls, statement: text, ...(from.length ? { from } : {}), ...(by ? { by } : {}), ...(a.has("--every-class") ? { everyClass: true } : {}) });
  process.stdout.write(`standing rule ${rule.ref.id} is in force\n`);
  return 0;
}

async function precedentRetire(args: string[]): Promise<number> {
  const a = parseArgs(COMMANDS["precedent-retire"], args);
  const [file, id] = a.words as [string, string];
  const reason = a.text("--reason")!;
  const rt = await buildRuntime(file);
  if (await refusedWhileRunning(rt, "precedent-retire", file)) return 1;
  await rt.controller.retireRule(id, reason, a.text("--by"));
  process.stdout.write(`standing rule ${id} retired\n`);
  return 0;
}

const HANDLERS: Record<CommandName, (args: string[]) => Promise<number>> = {
  validate,
  run,
  status,
  report,
  trace,
  findings,
  reopen,
  retry,
  reject,
  accept,
  decisions,
  rule,
  "rule-batch": ruleBatch,
  precedents,
  "precedent-add": precedentAdd,
  "precedent-retire": precedentRetire,
  stop,
  graph,
  selftest,
  cases,
  replay,
};

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || !Object.hasOwn(HANDLERS, cmd)) {
    process.stderr.write(USAGE);
    return 2;
  }
  const name = cmd as CommandName;
  try {
    // Each command reads its command line first, against what it declares, and throws `ArgsUsage` before it does anything else.
    return await HANDLERS[name](rest);
  } catch (err) {
    if (!(err instanceof ArgsUsage)) throw err;
    process.stderr.write(`percheron: ${name}: ${err.message}\n  ${COMMANDS[name].usage}\n`);
    return 2;
  }
}

// A reader that closes early (`percheron precedents spec.yaml | head`) is not an error: stop writing and leave.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(0);
    throw err;
  });
}

main(process.argv.slice(2))
  // The ledger's lock goes back when the command is done, not when the last timer or socket lets the process end.
  .finally(releaseAllLocks)
  .then(
  // Set the code and let the process end by itself: `process.exit` here cut a
  // large `--json` report off at the pipe buffer (64 KB).
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`percheron: ${(err as Error).message}\n`);
    process.exit(1);
  },
);
