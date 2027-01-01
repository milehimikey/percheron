// Say what TLC made of a recorded ledger: read to the end, or stopped, and at which event.
//   node explain.mjs <TLC output> <TraceRun.events.json>
import { readFileSync } from "node:fs";

const out = readFileSync(process.argv[2], "utf8");
const { events, unfollowed, respecAt } = JSON.parse(readFileSync(process.argv[3], "utf8"));
const show = (e) => `ledger event ${e.seq} (${e.at}): ${e.k}${e.n !== "-" ? ` ${e.n}` : ""}${e.s !== "-" ? ` at ${e.s}` : ""}${e.x !== "-" ? ` (${e.x})` : ""}`;
// The last value of `i` TLC printed is the event it was about to read.
const reached = [...out.matchAll(/\/\\ i = (\d+)/g)].map((m) => Number(m[1])).at(-1);
// One node's state in the last state TLC printed, cut down to what a reader needs.
const nodeAt = (key) => {
  const state = out.slice(out.lastIndexOf("\nState "));
  const from = Math.max(state.indexOf(`"${key}" :>`), state.indexOf(`${key} |->`));
  if (from < 0) return "(not printed)";
  const text = state.slice(from, from + 6000);
  const field = (name) => new RegExp(`\\b${name} \\|-> ("[^"]*"|\\{[^}]*\\}|\\d+|TRUE|FALSE)`).exec(text)?.[1] ?? "?";
  return `phase ${field("phase")}, step ${field("step")}, tasks out ${field("out")}, hops ${field("hops")}, generation ${field("gen")}, stopped at ${field("stopped")}`;
};

if (/No error has been found/.test(out)) {
  console.log(`conforms: all ${events.length} events are ones the model allows, and its properties held at each`);
  if (respecAt) console.log(`  the pipeline was changed at ledger event ${respecAt}: nothing before it was checked, and ${unfollowed.length} node(s) in flight then were not followed unless sent back to the beginning`);
  process.exit(0);
}
const violated = /Invariant (\w+) is violated/.exec(out)?.[1];
if (violated && reached !== undefined) {
  const e = events[reached - 2];
  console.log(`PROPERTY BROKEN: ${violated} does not hold after ${e ? show(e) : "the start"}`);
  if (e) console.log(`  the model's state for ${e.n}: ${nodeAt(e.n)}`);
  process.exit(1);
}
if (/Deadlock reached/.test(out) && reached !== undefined) {
  const e = events[reached - 1];
  console.log(`DOES NOT CONFORM: the model does not allow ${show(e)}`);
  console.log(`  the model's state for ${e.n} just before: ${nodeAt(e.n)}`);
  const before = events.slice(0, reached - 1).filter((p) => p.n === e.n).slice(-4);
  if (before.length) console.log(`  the events about ${e.n} before it:\n${before.map((p) => `    ${show(p)}`).join("\n")}`);
  process.exit(1);
}
console.log("the model checker did not run to a verdict:");
console.log(out.split("\n").filter((l) => /error|exception|unknown|undefined/i.test(l)).slice(0, 8).join("\n") || out.split("\n").slice(-8).join("\n"));
process.exit(2);
