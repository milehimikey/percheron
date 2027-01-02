/**
 * The commands that write to the ledger or spend, as they are typed: the
 * built CLI against a real repository and a stand-in for the agent binary.
 * No real agent runs. What is pinned here is that a command line with a
 * mistake in it is refused with exit 2 and a message naming the flag, and
 * that nothing was written and no agent started; and that the same commands,
 * typed rightly in either spelling of a value, still do what they did.
 */

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("./cli.js", import.meta.url));

let root: string;
let repo: string;
let started: string;
let ledger: string;

/** Stands in for the agent: notes that it was started, does the work, files its report. */
const agent = (log: string) => `#!/bin/sh
echo started >> "${log}"
add_dir=""; prev=""
for a in "$@"; do [ "$prev" = "--add-dir" ] && add_dir="$a"; prev="$a"; done
echo made > made.txt
echo "# report" > "$add_dir/report.md"
printf '{"type":"result","subtype":"success","is_error":false,"num_turns":9,"total_cost_usd":0.37,"duration_ms":52000,"result":"ok {\\\\"exit\\\\":\\\\"done\\\\"}"}'
`;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "percheron-cli-args-"));
  repo = join(root, "repo");
  started = join(root, "started.log");
  ledger = join(repo, ".percheron", "ledger-smoke.json");
  await mkdir(join(repo, "roles"), { recursive: true });
  const bin = join(root, "agent");
  await writeFile(bin, agent(started));
  await chmod(bin, 0o755);
  await writeFile(join(repo, "plan.yaml"), 'workplanVersion: "0.1"\ndefaults: { base: main }\nnodes:\n  - key: n1\n    title: Node one\n  - key: n2\n    title: Node two\n');
  await writeFile(join(repo, "roles", "implementer.md"), "do the work\n");
  await writeFile(join(repo, ".gitignore"), ".percheron/\n");
  await writeFile(join(repo, "review.yaml"), "rulings: []\n");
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
      '    - { id: verify, kind: check, run: [["test", "-f", "made.txt"]], on: { done: sign-off, failed: implement } }',
      '    - { id: sign-off, kind: human, gate: { summary: "Sign this off" }, acceptance: { observer: sign-off }, on: { done: node-done, failed: escalate } }',
      "",
    ].join("\n"),
  );
  const git = (...a: string[]) => run("git", a, { cwd: repo });
  await git("init", "-q", "-b", "main");
  await git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "add", ".");
  await git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "one");
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function percheron(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return run(process.execPath, [CLI, ...args], { cwd: repo }).then(
    (r) => ({ code: 0, ...r }),
    (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: typeof e.code === "number" ? e.code : -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }),
  );
}
const agentsStarted = async () => (await readFile(started, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
const ledgerText = () => readFile(ledger, "utf8");
const exists = (path: string) => stat(path).then(() => true, () => false);
const branches = async () => (await run("git", ["branch", "--list"], { cwd: repo })).stdout;
const E = "engagement.yaml";

/** Each line is refused with exit 2 and the message; the usage line of its command follows; nothing is printed to stdout. */
async function allRefused(lines: Array<[string[], RegExp]>): Promise<void> {
  for (const [args, message] of lines) {
    const got = await percheron(...args);
    const line = args.join(" ");
    assert.equal(got.code, 2, `${line}\n${got.stderr}`);
    assert.match(got.stderr, message, line);
    assert.match(got.stderr, new RegExp(`^percheron: ${args[0]}: `), line);
    assert.match(got.stderr, new RegExp(`\\n  percheron ${args[0]}\\s+<engagement\\.yaml>`), `${line}: the usage line follows`);
    assert.equal(got.stdout, "", line);
  }
}

test("cli: a mistyped `run` or `selftest` is refused before a ledger exists or an agent starts", async () => {
  await allRefused([
    // `run` has no way to run one node: a flag that seems to ask for it once ran them all.
    [["run", E, "--node", "n1"], /run has no flag "--node" \(it has --plan, --once, --poll-ms, --max-ticks\)/],
    [["run", E, "--max-tick", "5"], /run has no flag "--max-tick"/],
    [["run", E, "--max_ticks=5"], /run has no flag "--max_ticks"/],
    [["run", E, "--dry-run"], /run has no flag "--dry-run"/],
    [["run", E, "--plan=true"], /--plan takes no value/],
    [["run", E, "--once=1"], /--once takes no value/],
    [["run", E, "--max-ticks"], /--max-ticks needs a value and has none/],
    [["run", E, "--max-ticks", "--once"], /--max-ticks needs a value and has none/],
    [["run", E, "--max-ticks", "five"], /--max-ticks takes a whole number from 0 to 1000000000, not "five"/],
    [["run", E, "--max-ticks=1.5"], /--max-ticks takes a whole number/],
    [["run", E, "--max-ticks", "1", "--max-ticks", "2"], /--max-ticks is given twice \("1" and "2"\)/],
    [["run", E, "--poll-ms", "fast"], /--poll-ms takes a whole number from 0 to 2147483647, not "fast"/],
    [["run", E, "--poll-ms=-5"], /--poll-ms takes a whole number/],
    [["run", E, "n1"], /run takes an engagement file and no other word, and "n1" is one word too many/],
    [["run", "--once"], /run needs an engagement file/],
    // Flags that do not go together: one of them once won and the rest were dropped.
    [["run", E, "--once", "--plan", "--poll-ms", "5", "--max-ticks", "3"], /--plan and --once are both given: --plan prints the graph and dispatches nothing, --once runs one tick/],
    [["run", E, "--plan", "--poll-ms", "5"], /--plan and --poll-ms are both given/],
    [["run", E, "--max-ticks=3", "--plan"], /--plan and --max-ticks are both given/],
    [["run", E, "--once", "--max-ticks", "7"], /--once and --max-ticks are both given: --once runs one tick, whatever the most is/],
    [["run", E, "--poll-ms", "5", "--once"], /--once and --poll-ms are both given/],
    [["run", E, "\u2014once"], /"\u2014once" begins with a dash that is not "-" \(U\+2014\): it looks like a flag typed with the wrong dash/],
    [["run", E, "\u2013\u2013max-ticks", "5"], /begins with a dash that is not "-" \(U\+2013\)/],
    [["selftest", E, "--node", "1"], /selftest has no flag "--node" \(it has --nodes, --base, --poll-ms\)/],
    [["selftest", E, "--nodes"], /--nodes needs a value and has none/],
    [["selftest", E, "--nodes", "--base", "main"], /--nodes needs a value and has none/],
    [["selftest", E, "--nodes", "two"], /--nodes takes a whole number from 1 to 1000, not "two"/],
    [["selftest", E, "--nodes=0"], /--nodes takes a whole number from 1 to 1000, not "0"/],
    [["selftest", E, "--nodes", "1", "--nodes", "9"], /--nodes is given twice/],
    [["selftest", E, "--base"], /--base needs a value and has none/],
    [["selftest", E, "--base=main", "--max-usd", "1"], /selftest has no flag "--max-usd"/],
    [["selftest", E, "--poll-ms=soon"], /--poll-ms takes a whole number/],
  ]);
  assert.equal(await exists(join(repo, ".percheron")), false, "no state directory: no runtime was built");
  assert.equal(await agentsStarted(), 0);
  assert.equal((await branches()).trim(), "* main", "no branch was cut");
});

test("cli: `run` with its flags in either spelling runs as it did: both nodes reach the gate", async () => {
  const plan = await percheron("run", E, "--plan");
  assert.equal(plan.code, 0, plan.stderr);
  assert.match(plan.stdout, /n1 +deps=\[\]/);
  assert.equal(await agentsStarted(), 0, "--plan dispatches nothing");
  const got = await percheron("run", E, "--poll-ms=20", "--max-ticks", "500");
  assert.equal(got.code, 0, got.stderr);
  assert.deepEqual(JSON.parse(got.stdout), { done: [], escalated: [], parked: ["n1", "n2"], pending: [] });
  assert.equal(await agentsStarted(), 2);
});

test("cli: a mistyped accept, reject, reopen or retry is refused and the ledger is as it was", async () => {
  const before = await ledgerText();
  const agents = await agentsStarted();
  await allRefused([
    [["accept", E, "n1", "--bye", "mk"], /accept has no flag "--bye" \(it has --all, --by, --note\)/],
    [["accept", E, "n1", "--by"], /--by needs a value and has none/],
    [["accept", E, "n1", "--by", "--note", "ok"], /--by needs a value and has none: "--note" after it reads as a flag/],
    [["accept", E, "n1", "--by="], /--by needs a value and has none/],
    [["accept", E, "n1", "--by", "mk", "--by", "someone-else"], /--by is given twice \("mk" and "someone-else"\)/],
    [["accept", E, "n1"], /accept needs --by <value>/],
    [["accept", E, "--by", "mk"], /accept needs the nodes to sign off, or --all/],
    [["accept", E, "n1", "--all", "--by", "mk"], /accept takes nodes or --all, not both/],
    [["accept", E, "--all=yes", "--by", "mk"], /--all takes no value/],
    [["accept", E, "n1", "--by", "mk", "--note"], /--note needs a value and has none/],
    [["accept", E, "n1", "--by", "mk", "--reason", "fine"], /accept has no flag "--reason"/],
    // `reject` records no name: a `--by` was once read as nothing at all.
    [["reject", E, "n2", "--reason", "no", "--by", "mk"], /reject has no flag "--by" \(it has --reason, --feedback\)/],
    [["reject", E, "n2", "--reason"], /--reason needs a value and has none/],
    [["reject", E, "n2", "--reason", "--feedback", "x"], /--reason needs a value and has none/],
    [["reject", E, "n2", "--reason", "--was wrong"], /--reason needs a value and has none: "--was wrong" after it reads as a flag \(a value that looks like a flag is written --reason=<value>\)/],
    // The wrong dash, as a word processor writes it: once read as a node that did not exist, after the ledger was opened.
    [["accept", E, "n1", "\u2014all", "--by", "mk"], /"\u2014all" begins with a dash that is not "-" \(U\+2014\): it looks like a flag typed with the wrong dash/],
    [["accept", E, "n1", "\u2013\u2013by", "mk"], /looks like a flag typed with the wrong dash/],
    [["accept", E, "n1", "--by", "\u2212\u2212note"], /looks like a flag typed with the wrong dash/],
    [["reject", E, "n2", "\u2212\u2212reason", "no"], /begins with a dash that is not "-" \(U\+2212\)/],
    // A node named twice: `accept` once wrote two sign-offs for it.
    [["accept", E, "n1", "n1", "--by", "mk"], /accept is given the node "n1" twice/],
    [["accept", E, "n1", "n2", "n1", "--by", "mk"], /accept is given the node "n1" twice/],
    [["reopen", E, "n2", "n1", "n2", "--reason", "again"], /reopen is given the node "n2" twice/],
    [["reject", E, "n2", "--reason", "no", "--feedbck", "x"], /reject has no flag "--feedbck"/],
    [["reject", E, "n2", "--reason", "no", "--feedback"], /--feedback needs a value and has none/],
    [["reject", E, "n2"], /reject needs --reason <value>/],
    [["reject", E, "--reason", "no"], /reject needs an engagement file and one node/],
    [["reject", E, "n1", "n2", "--reason", "no"], /"n2" is one word too many/],
    [["reopen", E, "n1", "--reason", "again", "--dne"], /reopen has no flag "--dne" \(it has --reason, --feedback, --clear-feedback, --update-base, --done, --by\)/],
    [["reopen", E, "n1", "--reason", "again", "--done=yes"], /--done takes no value/],
    [["reopen", E, "n1", "--reason", "again", "--updatebase"], /reopen has no flag "--updatebase"/],
    [["reopen", E, "n1", "--reason", "again", "--by"], /--by needs a value and has none/],
    [["reopen", E, "n1", "--reason", "again", "--feedback", "--done"], /--feedback needs a value and has none/],
    [["reopen", E, "n1", "--reason", "again", "--reason", "or this"], /--reason is given twice/],
    [["reopen", E, "n1", "--reason", "again", "--feedback", "a note", "--clear-feedback"], /--feedback and --clear-feedback are both given/],
    [["reopen", E, "n1", "--done"], /reopen needs --reason <value>/],
    [["reopen", E, "--reason", "again"], /reopen needs an engagement file and at least one node/],
    [["retry", E, "n1", "--reason", "fixed", "--att", "verify"], /retry has no flag "--att" \(it has --reason, --at, --by\)/],
    [["retry", E, "n1", "--reason", "fixed", "--at"], /--at needs a value and has none/],
    [["retry", E, "n1", "--reason", "fixed", "--at", "--by", "mk"], /--at needs a value and has none/],
    [["retry", E, "n1", "--reason", "fixed", "--at=verify", "--at=implement"], /--at is given twice/],
    [["retry", E, "n1", "n2", "--reason", "fixed"], /retry takes an engagement file and one node, and "n2" is one word too many/],
    [["retry", E, "n1", "--feedback", "x", "--reason", "fixed"], /retry has no flag "--feedback"/],
    [["retry", E, "n1"], /retry needs --reason <value>/],
  ]);
  assert.equal(await ledgerText(), before, "nothing was written");
  assert.equal(await agentsStarted(), agents);
});

test("cli: a mistyped ruling, rule-batch or precedent is refused and the ledger is as it was", async () => {
  const before = await ledgerText();
  await allRefused([
    [["rule", E, "d1", "--confirm", "--bye", "mk"], /rule has no flag "--bye" \(it has --confirm, --overrule, --overrule-with, --except, --reason, --class-wide, --by, --dry-run\)/],
    [["rule", E, "d1", "--confirm", "--by"], /--by needs a value and has none/],
    [["rule", E, "d1", "--confirm", "--by", "--reason", "it stands"], /--by needs a value and has none/],
    [["rule", E, "d1", "--confirm", "--by", "mk", "--by=other"], /--by is given twice/],
    [["rule", E, "d1", "--confirm", "--reason"], /--reason needs a value and has none/],
    [["rule", E, "d1", "--confirm", "--reason", "a", "--reason", "b"], /--reason is given twice \("a" and "b"\)/],
    [["rule", E, "d1", "--confirm=yes"], /--confirm takes no value/],
    [["rule", E, "d1", "--confirm", "--dryrun"], /rule has no flag "--dryrun"/],
    [["rule", E, "d1", "--confirm", "--dry-run=true"], /--dry-run takes no value/],
    [["rule", E, "d1", "--confirm", "--classwide"], /rule has no flag "--classwide"/],
    [["rule", E, "d1", "--overrule"], /--overrule needs a value and has none/],
    // The option id was once taken from whatever came next, a flag included.
    [["rule", E, "d1", "--overrule", "--reason", "b is right"], /--overrule needs a value and has none: "--reason" after it reads as a flag/],
    [["rule", E, "d1", "--overrule", "a", "--overrule", "b"], /--overrule is given twice/],
    [["rule", E, "d1", "--overrule-with"], /--overrule-with needs a value and has none/],
    [["rule", E, "d1", "--overule", "b"], /rule has no flag "--overule"/],
    [["rule", E, "d1", "--overrule", "b", "--overrule-with", "my own"], /--overrule and --overrule-with are both given: a ruling is one of --confirm, --overrule <option-id>, --overrule-with "<your own option>" and --except/],
    [["rule", E, "d1", "--confirm", "--except"], /--confirm and --except are both given/],
    [["rule", E, "d1", "--reason", "why"], /rule needs one of --confirm, --overrule <option-id>, --overrule-with "<your own option>" and --except/],
    [["rule", E, "d1", "--except", "--overrule-with", "mine"], /--overrule-with and --except are both given/],
    [["rule", E, "d1", "--overrule=b", "--confirm"], /--confirm and --overrule are both given/],
    [["rule", E, "--confirm"], /rule needs an engagement file and one decision id/],
    [["rule", E, "d1", "d2", "--confirm"], /"d2" is one word too many/],
    // A dry run that is misspelt is not a dry run: it once recorded every ruling in the file.
    [["rule-batch", E, "review.yaml", "--dryrun"], /rule-batch has no flag "--dryrun" \(it has --dry-run\)/],
    [["rule-batch", E, "review.yaml", "--dry_run"], /rule-batch has no flag "--dry_run"/],
    [["rule-batch", E, "review.yaml", "--dry-run=1"], /--dry-run takes no value/],
    [["rule-batch", E, "review.yaml", "--by", "mk"], /rule-batch has no flag "--by"/],
    [["rule-batch", E, "--dry-run"], /rule-batch needs an engagement file and one review file/],
    [["precedent-add", E, "--class", "c", "--text", "a rule", "--form", "d1"], /precedent-add has no flag "--form" \(it has --class, --text, --every-class, --from, --by\)/],
    [["precedent-add", E, "--class", "c", "--text"], /--text needs a value and has none/],
    [["precedent-add", E, "--class", "--text", "a rule"], /--class needs a value and has none/],
    [["precedent-add", E, "--class", "c", "--text", "a rule", "--every-class=1"], /--every-class takes no value/],
    [["precedent-add", E, "--class", "c", "--text", "a rule", "--from"], /--from needs a value and has none/],
    [["precedent-add", E, "--class", "c", "--text", "a rule", "--by"], /--by needs a value and has none/],
    [["precedent-add", E, "--class", "c", "--class", "d", "--text", "a rule"], /--class is given twice/],
    [["precedent-add", E, "--text", "a rule"], /precedent-add needs --class <value>/],
    [["precedent-add", E, "--class", "c"], /precedent-add needs --text <value>/],
    [["precedent-add", E, "--class", "c", "--text", "a", "rule"], /"rule" is one word too many/],
    [["precedent-retire", E, "smoke/c/1", "--reasn", "old"], /precedent-retire has no flag "--reasn" \(it has --reason, --by\)/],
    [["precedent-retire", E, "smoke/c/1", "--reason"], /--reason needs a value and has none/],
    [["precedent-retire", E, "smoke/c/1", "--reason", "old", "--by"], /--by needs a value and has none/],
    [["precedent-retire", E, "smoke/c/1"], /precedent-retire needs --reason <value>/],
    [["precedent-retire", E, "--reason", "old"], /precedent-retire needs an engagement file and one rule id/],
  ]);
  assert.equal(await ledgerText(), before, "nothing was written");
});

test("cli: the commands that only read refuse what they cannot read too", async () => {
  const before = await ledgerText();
  await allRefused([
    [["status", E, "--jsn"], /status has no flag "--jsn" \(it has --json\)/],
    [["status", E, "--json=true"], /--json takes no value/],
    [["report", E, "--nodes", "3"], /report takes an engagement file and no other word, and "3" is one word too many/],
    [["decisions", E, "--al"], /decisions has no flag "--al"/],
    [["cases", E, "--node"], /--node needs a value and has none/],
    [["cases", E, "--node", "--json"], /--node needs a value and has none/],
    [["trace", E, "--ledger"], /--ledger needs a value and has none/],
    [["trace", E, "--out", "--json"], /--out needs a value and has none/],
    [["graph", E, "runs", "--nod", "n1"], /graph has no flag "--nod"/],
    [["stop", E, "--force"], /stop has no flag "--force" \(it takes no flags\)/],
    [["validate", E, "--strict"], /validate has no flag "--strict"/],
    [["findings", E, "--json", "--json=1"], /--json takes no value/],
    [["precedents", E, "extra"], /"extra" is one word too many/],
    // One way of printing once won and the other flag did nothing.
    [["cases", E, "--json", "--paths"], /--paths and --json are both given: each is a way to print the cases, and only one is printed/],
    [["decisions", E, "--stale", "--all", "--template", "--json"], /--all and --stale are both given: each says which decisions to list/],
    [["decisions", E, "--template", "--json"], /--json and --template are both given/],
    [["decisions", E, "--all", "--template"], /--all and --template are both given: the review file is of the decisions awaiting a ruling/],
    [["decisions", E, "--template", "--stale"], /--stale and --template are both given/],
    [["report", E, "--json", "--nodes"], /--nodes and --json are both given: --json has every node already/],
    [["graph", E, "--node", "n1"], /--node is given and no question is/],
    [["graph", E, "--class=naming"], /--class is given and no question is/],
    [["graph", E, "--json"], /--json is given and no question is: with no question the questions are listed, and --json would do nothing/],
    [["status", E, "\uFF0Djson"], /looks like a flag typed with the wrong dash/],
  ]);
  assert.equal(await ledgerText(), before);
});

test("cli: typed rightly, in either spelling and with flags before the words, the write commands do what they did", async () => {
  // A reason that begins with a dash, given with the equals sign, is recorded as written.
  const rejected = await percheron("reject", E, "n2", "--reason=-1 was wrong", "--feedback=--more tests");
  assert.equal(rejected.code, 0, rejected.stderr);
  assert.match(rejected.stdout, /smoke: n2 is escalated: this gate's `failed` route is `escalate`/);
  assert.match(await ledgerText(), /"-1 was wrong"/);
  assert.match(await ledgerText(), /--more tests/);

  const retried = await percheron("retry", "--by=mk", "--at", "verify", "--reason", "the check was at fault", E, "n2");
  assert.equal(retried.code, 0, retried.stderr);
  assert.equal(retried.stdout, "smoke: n2 is back at verify; `percheron run` continues from there\n");

  const accepted = await percheron("accept", E, "n1", "--by=mk", "--note", "read it through");
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.equal(accepted.stdout, `smoke: mk signed off 1 node(s): n1\nresume with \`percheron run ${E}\`\n`);
  assert.match(await ledgerText(), /"signed off by mk: read it through"/);

  const ran = await percheron("run", E, "--poll-ms", "20");
  assert.equal(ran.code, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), { done: ["n1"], escalated: [], parked: ["n2"], pending: [] });

  const all = await percheron("accept", "--all", "--by", "mk", E);
  assert.equal(all.code, 0, all.stderr);
  assert.match(all.stdout, /smoke: mk signed off 1 node\(s\): n2/);

  // After a value flag, a word that opens with a dash and no letter is the value: a bulleted note, a reason that opens with a number.
  const reopened = await percheron("reopen", E, "n1", "n2", "--done", "--reason", "-1 was wrong, again", "--by=mk", "--feedback", "- add tests");
  assert.equal(reopened.code, 0, reopened.stderr);
  assert.equal(reopened.stdout, "smoke: reopened 2 node(s): n1, n2; `percheron run` starts them again\n");
  assert.match(await ledgerText(), /"-1 was wrong, again"/);
  assert.match(await ledgerText(), /"humanNote": "- add tests"/);
  // The flags that exclude each other still work alone, and the flags that go together still go together.
  for (const args of [["cases", E, "--paths", "--escalated", "--node", "n1"], ["cases", E, "--json", "--node=n1"], ["decisions", E, "--stale", "--json"], ["decisions", E, "--all"], ["decisions", E, "--template"], ["report", E, "--nodes"], ["report", E, "--json"], ["run", E, "--plan"]]) {
    const got = await percheron(...args);
    assert.equal(got.code, 0, `${args.join(" ")}\n${got.stderr}`);
  }

  const added = await percheron("precedent-add", E, "--class=naming", "--text", "names are kebab-case", "--every-class", "--by", "mk");
  assert.equal(added.code, 0, added.stderr);
  assert.equal(added.stdout, "standing rule smoke/naming/1 is in force\n");
  const retired = await percheron("precedent-retire", E, "smoke/naming/1", "--reason", "\u2014 case is not the point", "--by=mk");
  assert.equal(retired.code, 0, retired.stderr);
  assert.equal(retired.stdout, "standing rule smoke/naming/1 retired\n");
  assert.match(await ledgerText(), /"\u2014 case is not the point"/);

  // A ruling that is read reaches the ledger's own answer: the decision is not there. Exit 1, not 2.
  const ruled = await percheron("rule", E, "d1", "--overrule=b", "--reason=-1 was wrong", "--by", "mk", "--class-wide", "--dry-run");
  assert.equal(ruled.code, 1);
  assert.match(ruled.stderr, /d1: no such decision on the ledger/);
  const batch = await percheron("rule-batch", E, "review.yaml", "--dry-run");
  assert.equal(batch.code, 0, batch.stderr);
  assert.match(batch.stdout, /review\.yaml: no rulings filled in/);
});

test("cli: no command, or one that does not exist, prints every usage line and exits 2", async () => {
  for (const args of [[], ["bogus", E], ["--help"]]) {
    const got = await percheron(...args);
    assert.equal(got.code, 2);
    assert.match(got.stderr, /^usage:\n  percheron validate <engagement\.yaml> \[--json\]\n/);
    assert.match(got.stderr, /`--flag value` or `--flag=value`/);
  }
});
