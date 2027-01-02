/**
 * `percheron replay` as it is typed: the built CLI against a real repository
 * and a stand-in for the agent binary. No real agent runs. What is pinned here
 * is what the command line is trusted for: a ceiling that is read or refused
 * and never dropped, and a plain replay whose output has not changed shape.
 */

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("./cli.js", import.meta.url));

let root: string;
let repo: string;
let started: string;
let caseFile: string;

/**
 * Stands in for the agent: notes that it was started, does the work, and
 * reports a cost. The model named `over` reports $3 against a limit of $2.
 */
const agent = (log: string) => `#!/bin/sh
echo started >> "${log}"
printf '%s\\n' "$*" > "${log}.prompt"
model=""; prev=""
for a in "$@"; do [ "$prev" = "--model" ] && model="$a"; prev="$a"; done
echo made > made.txt
cost=0.37
[ "$model" = "over" ] && cost=3
printf '{"type":"result","subtype":"success","is_error":false,"num_turns":9,"total_cost_usd":%s,"duration_ms":52000,"result":"ok {\\\\"exit\\\\":\\\\"done\\\\"}"}' "$cost"
`;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "percheron-cli-replay-"));
  repo = join(root, "repo");
  started = join(root, "started.log");
  await mkdir(join(repo, "roles"), { recursive: true });
  const bin = join(root, "agent");
  await writeFile(bin, agent(started));
  await chmod(bin, 0o755);
  await writeFile(join(repo, "plan.yaml"), 'workplanVersion: "0.1"\ndefaults: { base: main }\nnodes:\n  - key: n1\n    title: Node one\n');
  await writeFile(join(repo, "roles", "implementer.md"), "do the work\n");
  await writeFile(join(repo, ".gitignore"), ".percheron/\n");
  await writeFile(
    join(repo, "engagement.yaml"),
    [
      'specVersion: "0.1"',
      "engagement: { name: smoke }",
      "adapters:",
      "  local-subagent:",
      `    claudeBin: ${bin}`,
      "work:",
      "  provider: workplan",
      "  config: { file: plan.yaml }",
      "roles:",
      "  implementer: { adapter: local-subagent, model: sonnet }",
      "pipeline:",
      "  entry: implement",
      "  guards: { maxRounds: 3, maxHops: 16 }",
      "  steps:",
      "    - { id: implement, kind: agent, role: implementer, contract: roles/implementer.md, produces: [report], on: { done: verify, failed: escalate } }",
      '    - { id: verify, kind: check, run: [["test", "-f", "made.txt"]], on: { done: node-done, failed: implement } }',
      "",
    ].join("\n"),
  );
  // The same engagement with a check step of three commands, the second of which fails.
  await writeFile(
    join(repo, "three.yaml"),
    (await readFile(join(repo, "engagement.yaml"), "utf8")).replace('run: [["test", "-f", "made.txt"]]', 'run: [["test", "-f", "made.txt"], ["test", "-f", "never-made.txt"], ["echo", "{key}", "coverage"]]'),
  );
  const git = (...a: string[]) => run("git", a, { cwd: repo });
  await git("init", "-q", "-b", "main");
  await git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "add", ".");
  await git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "one");
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  caseFile = join(root, "case.json");
  await writeFile(
    caseFile,
    JSON.stringify({
      caseVersion: "0.1", engagement: "smoke", node: "n1", step: "implement", run: "run-1", at: "2026-12-14T00:00:00.000Z", role: "implementer", model: "sonnet",
      readOnly: false, produces: [], limits: { usd: 2, maxTurns: 40 },
      contract: { ref: "roles/implementer.md", sha256: "x", content: "do the work\n" },
      context: { title: "Node one", briefs: [], facts: {} },
      workspace: { branch: "impl/n1", base: "main", head, dirty: false, untracked: [] },
    }),
  );
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function replay(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return run(process.execPath, [CLI, "replay", "engagement.yaml", caseFile, ...args], { cwd: repo }).then(
    (r) => ({ code: 0, ...r }),
    (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: typeof e.code === "number" ? e.code : -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }),
  );
}
const agentsStarted = async () => (await readFile(started, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
const replayBranches = async () => (await run("git", ["branch", "--list", "replay/*"], { cwd: repo })).stdout.split("\n").filter((l) => l.trim()).length;

test("cli replay: a command line that cannot be read exits 2 before anything runs", async () => {
  const unread: Array<[string[], RegExp]> = [
    [["--max-usd"], /--max-usd needs a value and has none/],
    [["--max-usd", "--repeat", "3"], /--max-usd needs a value and has none/],
    [["--model", "--json"], /--model needs a value and has none/],
    [["--bogus"], /replay has no flag "--bogus"/],
    [["--maxusd=1", "--repeat", "3"], /replay has no flag "--maxusd"/],
    [["--keep=1"], /--keep takes no value/],
    [["--max-usd=abc"], /--max-usd takes a number of dollars above zero/],
    [["--seed", "4294967296"], /--seed takes a whole number from 0 to 2147483647/],
    [["--model", "a", "--binding", "a"], /named both as a model \(--model\) and as an adapter \(--binding\)/],
  ];
  for (const [args, message] of unread) {
    const got = await replay(...args);
    assert.equal(got.code, 2, args.join(" "));
    assert.match(got.stderr, message);
    assert.match(got.stderr, /percheron replay\s+<engagement\.yaml>/, "the usage line follows");
    assert.equal(got.stdout, "");
  }
  assert.equal(await agentsStarted(), 0);
  assert.equal(await replayBranches(), 0);
});

test("cli replay: --max-usd=<n> is a ceiling like --max-usd <n>: one the first run could pass starts nothing", async () => {
  // The case allows $2 a run. This line once started three agents and exited 0.
  for (const args of [["--max-usd=1", "--repeat", "3"], ["--max-usd", "1", "--repeat", "3"], ["--repeat=3", "--max-usd=1.99"]]) {
    const got = await replay(...args);
    assert.equal(got.code, 1, args.join(" "));
    assert.match(got.stderr, /worst case \$6\.00: 3 run\(s\)/);
    assert.match(got.stderr, /the first run \(n1\/implement\) may spend up to its task limit of \$2\.00, which is over the ceiling of \$1\.\d\d; nothing was started/);
  }
  assert.equal(await agentsStarted(), 0);
  assert.equal(await replayBranches(), 0);
});

test("cli replay: a plain replay's --json and report.json have the shape they had before comparisons, ceiling or not", async () => {
  const before = await agentsStarted();
  const got = await replay("--model=sonnet", "--max-usd=4.5", "--json");
  assert.equal(got.code, 0, got.stderr);
  const reports = JSON.parse(got.stdout) as Array<Record<string, Record<string, unknown>>>;
  assert.ok(Array.isArray(reports) && reports.length === 1, "a list of reports, as on main");
  const replays = join(repo, ".percheron", "replays");
  const dir = (await readdir(replays)).find((d) => d.startsWith("n1-implement-"))!;
  const filed = JSON.parse(await readFile(join(replays, dir, "report.json"), "utf8")) as Record<string, Record<string, unknown>>;
  for (const report of [reports[0]!, filed]) {
    assert.deepEqual(Object.keys(report).sort(), ["agent", "at", "case", "checks", "contract", "drift", "model", "notRun", "passed", "replay", "why", "workspace"]);
    assert.deepEqual(Object.keys(report["agent"]!).sort(), ["exit", "transcript", "usd"]);
    assert.deepEqual(Object.keys(report["case"]!).sort(), ["at", "engagement", "file", "node", "run", "sha256", "step"]);
    assert.deepEqual(Object.keys(report["model"]!).sort(), ["changed", "recorded", "used"]);
    assert.deepEqual(Object.keys(report["workspace"]!).sort(), ["branch", "files", "from", "kept", "left"]);
    assert.equal(report["passed"], true);
  }
  // No comparison file for a plain replay, and the ceiling is spoken of on stderr, off the JSON.
  assert.ok(!(await readdir(replays)).some((d) => d.startsWith("comparison-")));
  assert.match(got.stderr, /ceiling \$4\.50: \$0\.37 counted, worst case was \$2\.00/);
  assert.equal((await agentsStarted()) - before, 1);
});

test("cli replay: spend past the ceiling is said in the output and the comparison file, stops further runs, and exits 1", async () => {
  const before = await agentsStarted();
  const got = await replay("--model", "over", "--repeat", "3", "--max-usd", "5", "--seed", "1");
  assert.equal(got.code, 1, got.stderr);
  assert.equal((await agentsStarted()) - before, 2, "the third run is not started");
  assert.match(got.stdout, /ceiling \$5\.00: \$6\.00 counted, worst case was \$6\.00; 1 run\(s\) NOT STARTED/);
  assert.match(got.stdout, /THE CEILING WAS PASSED by \$1\.00: a run spent more than its task limit\. No run was started after it/);
  assert.match(got.stdout, /over\s+3\s+not run\s+the ceiling of \$5\.00 was passed: \$6\.00 is counted/);
  const replays = join(repo, ".percheron", "replays");
  const file = (await readdir(replays)).find((d) => d.startsWith("comparison-"))!;
  const comparison = JSON.parse(await readFile(join(replays, file), "utf8"));
  assert.deepEqual(comparison.ceiling, { maxUsd: 5, worstCaseUsd: 6, countedUsd: 6, unreported: [], notStarted: 1, exceededByUsd: 1 });
  assert.deepEqual(comparison.cases[0].rows.map((r: { usd: number | null; stopped?: boolean }) => [r.usd, r.stopped]), [[3, undefined], [3, undefined], [null, true]]);
});

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return run(process.execPath, [CLI, "replay", ...args], { cwd: repo }).then(
    (r) => ({ code: 0, ...r }),
    (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: typeof e.code === "number" ? e.code : -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }),
  );
}

test("cli replay: the commands of a step that an earlier one kept from running are named, in the output, the report and the comparison", async () => {
  const got = await cli("three.yaml", caseFile);
  assert.equal(got.code, 1, got.stderr);
  assert.match(got.stdout, /FAILED verify: test -f never-made\.txt/);
  assert.match(got.stdout, /\n  not run verify: `echo n1 coverage` was not run: `test -f never-made\.txt` failed first\n/);
  const json = await cli("three.yaml", caseFile, "--json");
  const [report] = JSON.parse(json.stdout) as Array<{ checks: Array<{ command: string }>; notRun: string[] }>;
  assert.deepEqual(report!.checks.map((c) => c.command), ["test -f made.txt", "test -f never-made.txt"]);
  assert.deepEqual(report!.notRun, ["verify: `echo n1 coverage` was not run: `test -f never-made.txt` failed first"]);
  // The plain form has the keys it had: the commands are new lines of `notRun`, not a new key.
  assert.deepEqual(Object.keys(report!).sort(), ["agent", "at", "case", "checks", "contract", "drift", "model", "notRun", "passed", "replay", "why", "workspace"]);

  const compared = await cli("three.yaml", caseFile, "--repeat", "2", "--json");
  assert.equal(compared.code, 1);
  const rows = (JSON.parse(compared.stdout) as { cases: Array<{ rows: Array<{ failed?: string; notRun?: string[] }> }> }).cases[0]!.rows;
  assert.deepEqual(rows.map((r) => [r.failed, r.notRun]), Array(2).fill(["verify: test -f never-made.txt", ["verify: `echo n1 coverage` was not run: `test -f never-made.txt` failed first"]]));
  const table = await cli("three.yaml", caseFile, "--repeat", "2");
  assert.match(table.stdout, /FAILED\s+\$0\.37\s+9\s+52\s+verify: test -f never-made\.txt \(1 not run after it\)/);
  assert.match(table.stderr, /not run verify: `echo n1 coverage` was not run/);
});

test("cli replay: the agent is told the replay's branch and workspace, never the node's, and the report says so", async () => {
  const c = JSON.parse(await readFile(caseFile, "utf8")) as { context: { facts: Record<string, string> }; workspace: Record<string, unknown> };
  const theirs = join(repo, ".percheron", "worktrees", "n1");
  c.context.facts = { branch: "impl/n1", base: "main", lastValidateFailure: `${theirs}/src/A.kt:3 does not compile; fix it and push impl/n1` };
  const withBranch = join(root, "case-branch.json");
  await writeFile(withBranch, JSON.stringify(c));
  const got = await cli("engagement.yaml", withBranch, "--keep", "--json");
  assert.equal(got.code, 0, got.stderr);
  const [report] = JSON.parse(got.stdout) as Array<{ drift: string[]; workspace: { branch: string; location: string } }>;
  const prompt = await readFile(`${started}.prompt`, "utf8");
  assert.match(report!.workspace.branch, /^replay\/n1-\d{14}$/);
  assert.ok(prompt.includes(`branch=${report!.workspace.branch}; base=main`), prompt);
  assert.ok(prompt.includes(`lastValidateFailure=${report!.workspace.location}/src/A.kt:3 does not compile; fix it and push ${report!.workspace.branch}`), prompt);
  assert.ok(!prompt.includes("impl/n1"), "the node's branch is nowhere in what the agent is given");
  assert.ok(!prompt.includes(theirs), "nor is the node's workspace");
  assert.deepEqual(report!.drift, [
    `the fact \`branch\` named the node's branch impl/n1: the replayed agent is given the replay's own in its place (${report!.workspace.branch})`,
    `the fact \`lastValidateFailure\` named the node's workspace ${theirs} and the node's branch impl/n1: the replayed agent is given the replay's own in its place (${report!.workspace.location}, ${report!.workspace.branch})`,
  ]);
  await run("git", ["worktree", "remove", "--force", report!.workspace.location], { cwd: repo });
  // In words, for a person: each is a line under the verdict.
  const plain = await cli("engagement.yaml", withBranch);
  assert.match(plain.stdout, /2 thing\(s\) not as they were/);
  assert.match(plain.stdout, /\n  not as it was: the fact `branch` named the node's branch impl\/n1: the replayed agent is given the replay's own in its place \(replay\/n1-\d{14}\)\n/);
});

test("cli replay: two replays of one case begun in the same second are two runs, each with its own agent, branch and workspace", async () => {
  // A replay is named by the second it began in. Two of one case in one second had one name, so the second was handed
  // the first's finished task and no agent ran for it: its checks then ran on a workspace nothing had worked in.
  // A runner on which the stand-in agent exits at once puts two replays that follow each other in one second; two
  // begun together are in one second anywhere.
  const before = await agentsStarted();
  const both = await Promise.all([cli("engagement.yaml", caseFile, "--json"), cli("engagement.yaml", caseFile, "--json")]);
  for (const got of both) assert.equal(got.code, 0, got.stderr);
  assert.equal((await agentsStarted()) - before, 2, "an agent ran for each");
  const reports = both.map((got) => (JSON.parse(got.stdout) as Array<{ replay: string; passed: boolean; workspace: { branch: string } }>)[0]!);
  assert.deepEqual(reports.map((r) => r.passed), [true, true]);
  assert.notEqual(reports[0]!.replay, reports[1]!.replay);
  assert.notEqual(reports[0]!.workspace.branch, reports[1]!.workspace.branch);
  for (const r of reports) assert.match(r.replay, /^\d{14}$/, "named as before, by a second");
});
