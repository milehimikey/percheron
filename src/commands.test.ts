/**
 * What the subcommands declare. The usage line of each is held to the flags
 * declared beside it, so the text a person reads and the flags the command
 * accepts are the same list; and every command refuses what it did not declare.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { ArgsUsage, parseArgs, type CommandDecl } from "./args.js";
import { COMMANDS, USAGE } from "./commands.js";

const all: CommandDecl[] = Object.values(COMMANDS);
/** A command line the command accepts: its words, and a value for each flag it cannot run without. */
const enough = (c: CommandDecl): string[] => [
  ...Array.from({ length: c.words.least }, (_, i) => `word${i}`),
  ...c.flags.flatMap((f) => (f.required ? [f.name, "value"] : [])),
];
const value = (f: { takes?: string }): string => (f.takes === "text" ? "value" : "1");
const refused = (c: CommandDecl, args: string[], message: RegExp) =>
  assert.throws(() => parseArgs(c, args), (err: Error) => err instanceof ArgsUsage && message.test(err.message), `${c.name} ${args.join(" ")}`);

/** Whether the usage line writes `[<flag> ...]...`: the bracket that opens with the flag is followed by an ellipsis. */
function repeats(usage: string, flag: string): boolean {
  const open = usage.indexOf(`[${flag} `);
  if (open < 0) return false;
  let depth = 0;
  for (let i = open; i < usage.length; i++) {
    if (usage[i] === "[") depth++;
    if (usage[i] === "]" && --depth === 0) return usage.startsWith("...", i + 1);
  }
  return false;
}

test("commands: each usage line names exactly the flags its command declares", () => {
  for (const [key, c] of Object.entries(COMMANDS)) {
    assert.equal(c.name, key);
    assert.match(c.usage, new RegExp(`^percheron ${c.name}\\s+<engagement\\.yaml>`));
    const named = [...new Set(c.usage.match(/--[a-z][a-z-]*/g) ?? [])].sort();
    assert.deepEqual(named, c.flags.map((f) => f.name).sort(), `${c.name}: the usage line and the declared flags`);
    assert.equal(new Set(c.flags.map((f) => f.name)).size, c.flags.length, `${c.name}: a flag declared twice`);
    for (const f of c.flags) {
      assert.match(f.name, /^--[a-z][a-z-]*$/);
      assert.ok(!f.many || f.takes === "text", `${c.name} ${f.name}: only a text flag is given more than once`);
      assert.equal(f.takes === "whole", f.range !== undefined, `${c.name} ${f.name}: a whole number has a range`);
      // A flag that may be given more than once is written with `...` after its bracket, and no other is.
      assert.equal(repeats(c.usage, f.name), !!f.many, `${c.name} ${f.name}: the usage line says ${f.many ? "it may repeat" : "it is given once"}`);
    }
  }
});

test("commands: the usage text lists every command once, and says how a value is written", () => {
  for (const c of all) assert.equal(USAGE.split("\n").filter((l) => l === `  ${c.usage}`).length, 1, c.name);
  assert.match(USAGE, /`--flag value` or `--flag=value`/);
  assert.match(USAGE, /refused with exit 2 before anything is done/);
});

test("commands: every command takes its own flags in either spelling, and refuses everything else", () => {
  for (const c of all) {
    const base = enough(c);
    assert.doesNotThrow(() => parseArgs(c, base), c.name);
    refused(c, [...base, "--no-such-flag"], new RegExp(`${c.name} has no flag "--no-such-flag"`));
    refused(c, [...base, "--no-such-flag=1"], new RegExp(`${c.name} has no flag "--no-such-flag"`));
    refused(c, [...base, "-x"], new RegExp(`${c.name} has no flag "-x"`));
    refused(c, c.flags.flatMap((f) => (f.required ? [f.name, "value"] : [])), new RegExp(`^${c.name} needs an engagement file`));
    for (const f of c.flags) {
      const others = base.filter((_, i) => !(f.required && (base[i] === f.name || base[i - 1] === f.name)));
      if (!f.takes) {
        assert.equal(parseArgs(c, [...others, f.name]).has(f.name), true, `${c.name} ${f.name}`);
        refused(c, [...others, `${f.name}=true`], new RegExp(`${f.name} takes no value`));
        continue;
      }
      const read = (args: string[]) => (f.takes === "text" ? parseArgs(c, args).text(f.name) : String(parseArgs(c, args).number(f.name)));
      assert.equal(read([...others, f.name, value(f)]), value(f), `${c.name} ${f.name} <value>`);
      assert.equal(read([...others, `${f.name}=${value(f)}`]), value(f), `${c.name} ${f.name}=<value>`);
      refused(c, [...others, f.name], new RegExp(`${f.name} needs a value and has none`));
      refused(c, [...others, f.name, "--no-such-flag"], new RegExp(`${f.name} needs a value and has none`));
      refused(c, [...others, `${f.name}=`], new RegExp(`${f.name} needs a value and has none`));
      if (f.many) assert.doesNotThrow(() => parseArgs(c, [...others, f.name, value(f), f.name, value(f)]), `${c.name} ${f.name} twice`);
      else refused(c, [...others, f.name, value(f), `${f.name}=${value(f)}`], new RegExp(`${f.name} is given twice`));
      if (f.takes !== "text") refused(c, [...others, `${f.name}=abc`], new RegExp(`${f.name} takes a `));
    }
  }
});

test("commands: the words each takes", () => {
  const one = ["validate", "run", "status", "report", "findings", "trace", "decisions", "precedents", "precedent-add", "stop", "selftest", "cases"] as const;
  for (const name of one) refused(COMMANDS[name], [...enough(COMMANDS[name]), "extra"], /"extra" is one word too many/);
  for (const name of ["retry", "reject", "rule", "rule-batch", "precedent-retire"] as const) {
    refused(COMMANDS[name], enough(COMMANDS[name]).slice(1), new RegExp(`^${name} needs an engagement file and one `));
    refused(COMMANDS[name], [...enough(COMMANDS[name]), "extra"], /"extra" is one word too many/);
  }
  refused(COMMANDS.reopen, ["eng.yaml", "--reason", "r"], /reopen needs an engagement file and at least one node/);
  assert.deepEqual(parseArgs(COMMANDS.reopen, ["eng.yaml", "n1", "n2", "n3", "--reason", "r"]).words, ["eng.yaml", "n1", "n2", "n3"]);
  assert.deepEqual(parseArgs(COMMANDS.accept, ["eng.yaml", "n1", "n2", "--by", "mk"]).words, ["eng.yaml", "n1", "n2"]);
  assert.deepEqual(parseArgs(COMMANDS.graph, ["eng.yaml", "runs", "--node", "n1"]).words, ["eng.yaml", "runs"]);
  refused(COMMANDS.graph, ["eng.yaml", "runs", "more"], /"more" is one word too many/);
});
