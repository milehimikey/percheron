/**
 * What each `percheron` subcommand accepts on its command line: its flags,
 * its words and its usage line, in one place. `parseArgs` (`args.ts`) holds
 * every command line to its command's declaration, so a flag is accepted
 * here or it is refused; `commands.test.ts` holds each usage line to the
 * flags declared beside it, so the two cannot drift apart.
 */

import type { CommandDecl, FlagDecl } from "./args.js";
import { REPLAY } from "./controller/replay-args.js";

const text = (name: string, more: Partial<FlagDecl> = {}): FlagDecl => ({ name, takes: "text", ...more });
const whole = (name: string, least: number, most: number): FlagDecl => ({ name, takes: "whole", range: [least, most] });
const on = (name: string): FlagDecl => ({ name });

/** The engagement file and nothing else. */
const SPEC_ONLY = { least: 1, most: 1, what: "an engagement file and no other word" };
const JSON_FLAG = on("--json");
/** The longest wait `setTimeout` keeps. */
const MAX_POLL_MS = 2 ** 31 - 1;

export const COMMANDS = {
  validate: {
    name: "validate",
    flags: [JSON_FLAG],
    words: SPEC_ONLY,
    usage: "percheron validate <engagement.yaml> [--json]",
  },
  run: {
    name: "run",
    flags: [on("--plan"), on("--once"), whole("--poll-ms", 0, MAX_POLL_MS), whole("--max-ticks", 0, 1_000_000_000)],
    words: SPEC_ONLY,
    excludes: [
      { flags: ["--plan", "--once"], why: "--plan prints the graph and dispatches nothing, --once runs one tick" },
      { flags: ["--plan", "--poll-ms"], why: "--plan prints the graph and does not run, so there is nothing to poll" },
      { flags: ["--plan", "--max-ticks"], why: "--plan prints the graph and does not run, so there are no ticks to count" },
      { flags: ["--once", "--poll-ms"], why: "--once runs one tick and does not wait for another" },
      { flags: ["--once", "--max-ticks"], why: "--once runs one tick, whatever the most is" },
    ],
    usage: "percheron run      <engagement.yaml> [--plan] [--once] [--poll-ms N] [--max-ticks N]",
  },
  status: {
    name: "status",
    flags: [JSON_FLAG],
    words: SPEC_ONLY,
    usage: "percheron status   <engagement.yaml> [--json]",
  },
  report: {
    name: "report",
    flags: [on("--nodes"), JSON_FLAG],
    words: SPEC_ONLY,
    excludes: [{ flags: ["--nodes", "--json"], why: "--json has every node already, so --nodes would add nothing" }],
    usage: "percheron report   <engagement.yaml> [--nodes] [--json]   (the scorecard, from the ledger: cost, rework, waits and a person's acts, per group and in total; --nodes adds a row per node)",
  },
  findings: {
    name: "findings",
    flags: [JSON_FLAG],
    words: SPEC_ONLY,
    usage: "percheron findings <engagement.yaml> [--json]   (what reviewing steps found, by class; the rules cited on more than one node; what people wrote when they sent work back)",
  },
  trace: {
    name: "trace",
    flags: [text("--ledger"), JSON_FLAG, text("--out")],
    words: SPEC_ONLY,
    usage: "percheron trace <engagement.yaml> [--ledger <file>] [--json] [--out <dir>]   (the ledger as the formal model in model/ reads it; --ledger reads that file ledger in place of the engagement's own; --out writes the files model/check.sh gives to the model checker)",
  },
  reopen: {
    name: "reopen",
    flags: [text("--reason", { required: true }), text("--feedback"), on("--clear-feedback"), on("--update-base"), on("--done"), text("--by")],
    words: { least: 2, most: Infinity, what: "an engagement file and at least one node" },
    excludes: [{ flags: ["--feedback", "--clear-feedback"], why: "one leaves a note, the other removes it" }],
    usage:
      "percheron reopen   <engagement.yaml> <node>... --reason \"<why>\" [--feedback \"<note for every role>\" | --clear-feedback] [--update-base] [--done] [--by <name>]   (nodes under way or escalated, one note for all of them; --done sends finished work back; refused while a controller runs)",
  },
  retry: {
    name: "retry",
    flags: [text("--reason", { required: true }), text("--at"), text("--by")],
    words: { least: 2, most: 2, what: "an engagement file and one node" },
    usage: "percheron retry    <engagement.yaml> <node> --reason \"<what was fixed>\" [--at <step>] [--by <name>]   (escalated node goes back to the step it stopped at, or to --at, with no new agent task before it; refused while a controller runs)",
  },
  reject: {
    name: "reject",
    flags: [text("--reason", { required: true }), text("--feedback")],
    words: { least: 2, most: 2, what: "an engagement file and one node" },
    usage: "percheron reject   <engagement.yaml> <node> --reason \"<why>\" [--feedback \"<note for the retry>\"]   (parked gate; takes the gate's `failed` route, which is `escalate` unless the spec sends it back to a step; refused while a controller runs)",
  },
  accept: {
    name: "accept",
    flags: [on("--all"), text("--by", { required: true }), text("--note")],
    words: { least: 1, most: Infinity, what: "an engagement file" },
    usage: "percheron accept   <engagement.yaml> (<node>... | --all) --by <name> [--note \"<note>\"]   (sign off nodes parked at a sign-off gate; refused while a controller runs)",
  },
  decisions: {
    name: "decisions",
    flags: [on("--all"), on("--stale"), JSON_FLAG, on("--template")],
    words: SPEC_ONLY,
    excludes: [
      { flags: ["--all", "--stale"], why: "each says which decisions to list, and only one list is printed" },
      { flags: ["--json", "--template"], why: "each is a way to print the decisions, and only one is printed" },
      { flags: ["--all", "--template"], why: "the review file is of the decisions awaiting a ruling, whatever else is asked for" },
      { flags: ["--stale", "--template"], why: "the review file is of the decisions awaiting a ruling, whatever else is asked for" },
    ],
    usage: "percheron decisions <engagement.yaml> [--all] [--stale] [--json] [--template]   (the review queue; --all includes ruled and superseded; --stale lists decisions, ruled or not, whose cited basis no longer reads as it did; --template prints a review file to fill in)",
  },
  "rule-batch": {
    name: "rule-batch",
    flags: [on("--dry-run")],
    words: { least: 2, most: 2, what: "an engagement file and one review file" },
    usage: "percheron rule-batch <engagement.yaml> <review.yaml> [--dry-run]   (a whole review session at once: one rerun per affected node; refused while a controller runs)",
  },
  rule: {
    name: "rule",
    flags: [on("--confirm"), text("--overrule"), text("--overrule-with"), on("--except"), text("--reason"), on("--class-wide"), text("--by"), on("--dry-run")],
    words: { least: 2, most: 2, what: "an engagement file and one decision id" },
    excludes: [{ flags: ["--confirm", "--overrule", "--overrule-with", "--except"], why: "a ruling is one of --confirm, --overrule <option-id>, --overrule-with \"<your own option>\" and --except" }],
    usage:
      "percheron rule     <engagement.yaml> <decision-id> (--confirm | --overrule <option-id> | --overrule-with \"<your own option>\" | --except) [--reason \"<why>\"] [--class-wide] [--by <name>] [--dry-run]   (refused while a controller runs)",
  },
  precedents: {
    name: "precedents",
    flags: [JSON_FLAG],
    words: SPEC_ONLY,
    usage: "percheron precedents <engagement.yaml> [--json]          (rules in force, and how rulings have gone per decision class)",
  },
  "precedent-add": {
    name: "precedent-add",
    flags: [text("--class", { required: true }), text("--text", { required: true }), on("--every-class"), text("--from", { many: true }), text("--by")],
    words: SPEC_ONLY,
    usage:
      "percheron precedent-add <engagement.yaml> --class <class> --text \"<the rule>\" [--every-class] [--from <decision-id>]... [--by <name>]   (a standing rule; --every-class lets a decision of any class be filed under it; --from names a decision that prompted it, once for each; refused while a controller runs)",
  },
  "precedent-retire": {
    name: "precedent-retire",
    flags: [text("--reason", { required: true }), text("--by")],
    words: { least: 2, most: 2, what: "an engagement file and one rule id" },
    usage: "percheron precedent-retire <engagement.yaml> <rule-id> --reason \"<why>\" [--by <name>]   (refused while a controller runs)",
  },
  stop: {
    name: "stop",
    flags: [],
    words: SPEC_ONLY,
    usage: "percheron stop     <engagement.yaml>                  (ends the controller only; agents keep running)",
  },
  selftest: {
    name: "selftest",
    flags: [whole("--nodes", 1, 1000), text("--base"), whole("--poll-ms", 0, MAX_POLL_MS)],
    words: SPEC_ONLY,
    usage: "percheron selftest <engagement.yaml> [--nodes <n>] [--base <branch>] [--poll-ms N]   (a trivial node through every step kind this spec uses, on its adapters and roles; real agents, small spend)",
  },
  graph: {
    name: "graph",
    flags: [text("--node"), text("--class"), JSON_FLAG],
    words: { least: 1, most: 2, what: "an engagement file and at most one question" },
    usage: "percheron graph    <engagement.yaml> [<question>] [--node <key>] [--class <class>] [--json]   (ask the graph the ledger service keeps; no question lists them)",
  },
  cases: {
    name: "cases",
    flags: [on("--escalated"), text("--node"), on("--paths"), JSON_FLAG],
    words: SPEC_ONLY,
    excludes: [{ flags: ["--paths", "--json"], why: "each is a way to print the cases, and only one is printed" }],
    usage: "percheron cases    <engagement.yaml> [--escalated] [--node <key>] [--paths] [--json]   (the dispatches on record, each with the file that says what the agent was given; --escalated keeps those of nodes that escalated afterwards)",
  },
  replay: REPLAY,
} satisfies Record<string, CommandDecl>;

export type CommandName = keyof typeof COMMANDS;

/** What `percheron` prints when it is given no command it knows. */
export const USAGE = [
  "usage:",
  ...Object.values(COMMANDS).map((c) => `  ${c.usage}`),
  "",
  "  A flag's value is written `--flag value` or `--flag=value`; one that looks like a flag (one or two dashes, then a letter) needs the second: --reason=\"--done was wrong\".",
  "  A command line that cannot be read (an unknown flag, a flag without its value, a value given twice, a number that is not one, two flags that do not go together) is refused with exit 2 before anything is done.",
  "",
].join("\n");
