/** The shared reader of command lines: what a command declares is accepted, and nothing else is passed over. */

import { test } from "node:test";
import assert from "node:assert/strict";

import { ArgsUsage, parseArgs, type CommandDecl } from "./args.js";

const DEMO: CommandDecl = {
  name: "demo",
  flags: [
    { name: "--reason", takes: "text", required: true },
    { name: "--by", takes: "text" },
    { name: "--from", takes: "text", many: true },
    { name: "--count", takes: "whole", range: [1, 10] },
    { name: "--max-usd", takes: "dollars" },
    { name: "--done" },
    { name: "--json" },
  ],
  words: { least: 1, most: 3, what: "an engagement file and at most two nodes" },
  usage: "percheron demo <engagement.yaml> [<node>] [<node>] --reason <why>",
};
const BARE: CommandDecl = { name: "bare", flags: [], words: { least: 1, most: 1, what: "an engagement file and no other word" }, usage: "percheron bare <engagement.yaml>" };

const refused = (args: string[], message: RegExp, command = DEMO) =>
  assert.throws(() => parseArgs(command, args), (err: Error) => err instanceof ArgsUsage && message.test(err.message), args.join(" "));

test("args: words, switches, text and numbers, with a value in either spelling and flags in any place", () => {
  const spaced = parseArgs(DEMO, ["eng.yaml", "n1", "--reason", "it was wrong", "--by", "mk", "--from", "a", "--from", "b", "--count", "3", "--max-usd", "2.50", "--done"]);
  const equals = parseArgs(DEMO, ["--reason=it was wrong", "--by=mk", "--done", "--from=a", "eng.yaml", "--from=b", "--count=3", "--max-usd=2.50", "n1"]);
  for (const a of [spaced, equals]) {
    assert.deepEqual(a.words, ["eng.yaml", "n1"]);
    assert.equal(a.text("--reason"), "it was wrong");
    assert.equal(a.text("--by"), "mk");
    assert.deepEqual(a.all("--from"), ["a", "b"]);
    assert.equal(a.number("--count"), 3);
    assert.equal(a.number("--max-usd"), 2.5);
    assert.equal(a.has("--done"), true);
    assert.equal(a.has("--json"), false);
  }
  const least = parseArgs(DEMO, ["eng.yaml", "--reason", "r"]);
  assert.equal(least.text("--by"), undefined);
  assert.deepEqual(least.all("--from"), []);
  assert.equal(least.number("--count"), undefined);
  // A flag's value is never taken for a word, and a value may hold an equals sign.
  assert.deepEqual(parseArgs(DEMO, ["--reason", "why", "eng.yaml"]).words, ["eng.yaml"]);
  assert.equal(parseArgs(DEMO, ["eng.yaml", "--reason=a=b"]).text("--reason"), "a=b");
  assert.equal(parseArgs(DEMO, ["eng.yaml", "--reason", "a=b"]).text("--reason"), "a=b");
  // A lone dash is a word, as it is to every other tool.
  assert.deepEqual(parseArgs(DEMO, ["eng.yaml", "-", "--reason", "-"]).words, ["eng.yaml", "-"]);
});

test("args: a value that begins with a dash is written with the equals sign", () => {
  assert.equal(parseArgs(DEMO, ["eng.yaml", "--reason=-1 was wrong"]).text("--reason"), "-1 was wrong");
  assert.equal(parseArgs(DEMO, ["eng.yaml", "--reason=--by"]).text("--reason"), "--by");
  refused(["eng.yaml", "--reason", "-1 was wrong"], /--reason needs a value and has none: "-1 was wrong" after it reads as a flag \(a value that begins with "-" is written --reason=<value>\)/);
  // A negative number reaches the number check, and is refused there, only when it is written with the equals sign.
  refused(["eng.yaml", "--reason=r", "--count=-1"], /--count takes a whole number from 1 to 10, not "-1"/);
  refused(["eng.yaml", "--reason=r", "--count", "-1"], /--count needs a value and has none/);
});

test("args: an unknown flag is refused and the command's flags are named", () => {
  refused(["eng.yaml", "--reason", "r", "--bye", "mk"], /demo has no flag "--bye" \(it has --reason, --by, --from, --count, --max-usd, --done, --json\)/);
  refused(["eng.yaml", "--reason", "r", "--bye=mk"], /demo has no flag "--bye"/);
  refused(["eng.yaml", "--reason", "r", "-d"], /demo has no flag "-d"/);
  refused(["eng.yaml", "--reason", "r", "--"], /demo has no flag "--"/);
  refused(["eng.yaml", "--Reason", "r"], /demo has no flag "--Reason"/);
  refused(["eng.yaml", "--json"], /bare has no flag "--json" \(it takes no flags\)/, BARE);
});

test("args: a flag that takes a value and has none is refused, whether it is last, before a flag, or empty", () => {
  refused(["eng.yaml", "--reason"], /--reason needs a value and has none$/);
  refused(["eng.yaml", "--reason", "--done"], /--reason needs a value and has none: "--done" after it reads as a flag/);
  refused(["eng.yaml", "--reason="], /--reason needs a value and has none/);
  refused(["eng.yaml", "--reason", ""], /--reason needs a value and has none/);
  refused(["eng.yaml", "--reason", "r", "--by"], /--by needs a value and has none/);
  refused(["eng.yaml", "--reason", "r", "--from", "--from", "a"], /--from needs a value and has none/);
});

test("args: a flag that takes one value is refused when given twice; a flag declared `many` is not", () => {
  refused(["eng.yaml", "--reason", "a", "--reason", "b"], /--reason is given twice \("a" and "b"\), and it takes one value/);
  refused(["eng.yaml", "--reason", "a", "--reason=a"], /--reason is given twice/);
  refused(["eng.yaml", "--reason", "a", "--count", "1", "--count", "2"], /--count is given twice/);
  assert.deepEqual(parseArgs(DEMO, ["eng.yaml", "--reason", "a", "--from", "x", "--from=x"]).all("--from"), ["x", "x"]);
  // A switch says one thing however often it is said.
  assert.equal(parseArgs(DEMO, ["eng.yaml", "--reason", "a", "--done", "--done"]).has("--done"), true);
});

test("args: a value given to a switch is refused", () => {
  refused(["eng.yaml", "--reason", "r", "--done=yes"], /--done takes no value, and "--done=yes" gives it one/);
  refused(["eng.yaml", "--reason", "r", "--json="], /--json takes no value/);
});

test("args: a number that is not one, or is out of range, is refused", () => {
  for (const bad of ["abc", "0", "11", "2.5", "1e1", "0x2", " 3", "3 ", "+3", "Infinity", "NaN"]) refused(["eng.yaml", "--reason", "r", `--count=${bad}`], /--count takes a whole number from 1 to 10, not "/);
  for (const bad of ["abc", "0", "-1", "1e3", "8usd", "Infinity", "NaN", "1.", ".5"]) refused(["eng.yaml", "--reason", "r", `--max-usd=${bad}`], /--max-usd takes a number of dollars above zero, such as 8 or 2\.50, not "/);
  assert.equal(parseArgs(DEMO, ["eng.yaml", "--reason", "r", "--count", "10"]).number("--count"), 10);
  assert.equal(parseArgs(DEMO, ["eng.yaml", "--reason", "r", "--count", "007"]).number("--count"), 7);
});

test("args: a required flag that is absent, and too few or too many words, are refused", () => {
  refused(["eng.yaml", "n1"], /demo needs --reason <value>/);
  refused(["--reason", "r"], /demo needs an engagement file and at most two nodes/);
  refused([], /bare needs an engagement file and no other word/, BARE);
  refused(["eng.yaml", "n1", "n2", "n3", "--reason", "r"], /demo takes an engagement file and at most two nodes, and "n3" is one word too many/);
  // An unquoted value of several words is the usual way to get here.
  refused(["eng.yaml", "--reason", "it", "was", "wrong", "again"], /"again" is one word too many \(a value that holds spaces is quoted\)/);
  refused(["eng.yaml", "extra"], /bare takes an engagement file and no other word, and "extra" is one word too many/, BARE);
});

test("args: reading a flag the command did not declare, or as the wrong kind, is a bug and throws plainly", () => {
  const a = parseArgs(DEMO, ["eng.yaml", "--reason", "r"]);
  for (const read of [() => a.has("--dne"), () => a.text("--feedback"), () => a.has("--reason"), () => a.text("--done"), () => a.number("--by"), () => a.text("--count"), () => a.all("--json")]) {
    assert.throws(read, (err: Error) => !(err instanceof ArgsUsage) && /is read as a/.test(err.message));
  }
});
