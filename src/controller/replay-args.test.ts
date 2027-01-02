/** The command line of `percheron replay`: read strictly, because a flag misread is money misspent. */

import { test } from "node:test";
import assert from "node:assert/strict";

import { replayArgs, ReplayUsage } from "./replay-args.js";

const refused = (args: string[], message: RegExp) => assert.throws(() => replayArgs(args), (err: Error) => err instanceof ReplayUsage && message.test(err.message), args.join(" "));

test("replay args: the spec, the cases and every flag, in either spelling of a value", () => {
  assert.deepEqual(replayArgs(["eng.yaml", "a.json"]), { spec: "eng.yaml", cases: ["a.json"], bindings: [{ name: "as recorded" }], repeat: 1, keep: false, json: false });
  const spaced = replayArgs(["eng.yaml", "a.json", "b.json", "--contract", "c.md", "--model", "sonnet,opus", "--binding", "ollama/qwen3:8b", "--repeat", "3", "--seed", "7", "--max-usd", "8", "--keep", "--json"]);
  const equals = replayArgs(["--contract=c.md", "--model=sonnet,opus", "--binding=ollama/qwen3:8b", "--repeat=3", "--seed=7", "--max-usd=8", "--keep", "--json", "eng.yaml", "a.json", "b.json"]);
  assert.deepEqual(spaced, {
    spec: "eng.yaml", cases: ["a.json", "b.json"], contract: "c.md",
    bindings: [{ name: "sonnet", model: "sonnet" }, { name: "opus", model: "opus" }, { name: "ollama/qwen3:8b", adapter: "ollama", model: "qwen3:8b" }],
    repeat: 3, seed: 7, maxUsd: 8, keep: true, json: true,
  });
  assert.deepEqual(equals, spaced);
  // A flag's value is never taken for the spec or a case, wherever the flag stands.
  assert.deepEqual(replayArgs(["--model", "sonnet", "eng.yaml", "a.json"]).spec, "eng.yaml");
  assert.equal(replayArgs(["eng.yaml", "a.json", "--max-usd=2.50"]).maxUsd, 2.5);
  assert.deepEqual(replayArgs(["eng.yaml", "a.json", "--model", "a", "--model=b"]).bindings.map((b) => b.name), ["a", "b"]);
});

test("replay args: a ceiling that cannot be read is refused, never dropped", () => {
  refused(["eng.yaml", "a.json", "--max-usd"], /--max-usd needs a value and has none/);
  refused(["eng.yaml", "a.json", "--max-usd", "--repeat", "3"], /--max-usd needs a value and has none/);
  refused(["eng.yaml", "a.json", "--max-usd="], /--max-usd needs a value and has none/);
  for (const bad of ["abc", "0", "-1", "1e3", "8usd", "Infinity", "NaN", "1.", ".5"]) refused(["eng.yaml", "a.json", `--max-usd=${bad}`], /--max-usd takes a number of dollars above zero/);
  refused(["eng.yaml", "a.json", "--max-usd", "8", "--max-usd", "80"], /--max-usd is given twice \("8" and "80"\)/);
  refused(["eng.yaml", "a.json", "--max_usd", "8"], /replay has no flag "--max_usd"/);
  refused(["eng.yaml", "a.json", "--maxusd=8"], /replay has no flag "--maxusd"/);
});

test("replay args: an unknown flag, a value flag with no value and a switch given a value are refused", () => {
  refused(["eng.yaml", "a.json", "--bogus"], /replay has no flag "--bogus" \(it has --contract, --model, --binding, --repeat, --seed, --max-usd, --keep, --json\)/);
  refused(["eng.yaml", "a.json", "-k"], /replay has no flag "-k"/);
  refused(["eng.yaml", "a.json", "--model", "--json"], /--model needs a value and has none/);
  refused(["eng.yaml", "a.json", "--model"], /--model needs a value and has none/);
  refused(["eng.yaml", "a.json", "--binding", "--keep"], /--binding needs a value/);
  refused(["eng.yaml", "a.json", "--contract"], /--contract needs a value/);
  refused(["eng.yaml", "a.json", "--seed"], /--seed needs a value/);
  refused(["eng.yaml", "a.json", "--keep=1"], /--keep takes no value/);
  refused(["eng.yaml", "a.json", "--json=true"], /--json takes no value/);
  refused(["eng.yaml", "a.json", "--contract", "a.md", "--contract", "b.md"], /--contract is given twice/);
  refused(["eng.yaml"], /needs an engagement file and at least one case file/);
  refused(["--json"], /needs an engagement file/);
});

test("replay args: numbers that are not ones, a seed two could be mistaken for, and bindings that cannot be told apart", () => {
  refused(["eng.yaml", "a.json", "--repeat", "0"], /--repeat takes a whole number from 1 to 1000, not "0"/);
  refused(["eng.yaml", "a.json", "--repeat", "2.5"], /--repeat takes a whole number/);
  refused(["eng.yaml", "a.json", "--seed", "x"], /--seed takes a whole number from 0 to 2147483647, not "x"/);
  refused(["eng.yaml", "a.json", "--seed", "2147483648"], /--seed takes a whole number from 0 to 2147483647/);
  refused(["eng.yaml", "a.json", "--seed", "4294967301"], /--seed takes a whole number/);
  assert.equal(replayArgs(["eng.yaml", "a.json", "--seed", "2147483647"]).seed, 2147483647);
  refused(["eng.yaml", "a.json", "--model", "a", "--binding", "a"], /"a" is named both as a model \(--model\) and as an adapter \(--binding\)/);
  refused(["eng.yaml", "a.json", "--model", "a,a"], /"a" is named twice; to run a binding more than once use --repeat/);
  refused(["eng.yaml", "a.json", "--binding", "ollama/"], /--binding takes <adapter> or <adapter>\/<model>/);
});
