/**
 * The command line of `percheron replay`, read strictly.
 *
 * A replay spends money, and a flag that is misread spends it wrongly: a
 * ceiling that was not understood is no ceiling. So nothing here is guessed
 * or passed over. A flag that is not one of replay's, a flag that takes a
 * value and has none, a value given twice to a flag that takes one, and a
 * number that is not one are each refused, before anything is built or run.
 *
 * A value is written `--flag value` or `--flag=value`; both mean the same
 * for every flag that takes one.
 *
 * The reading itself is `parseArgs` in `../args.ts`, which every subcommand
 * uses; what is here is what replay declares and what it makes of the result.
 */

import { ArgsUsage, parseArgs, type CommandDecl } from "../args.js";
import { bindingsNamed, MAX_SEED } from "./replay.js";
import type { ReplayBinding } from "./replay.js";

/** The command line cannot be read as a replay. The CLI exits 2 on it. It is the shared reader's refusal under the name replay gave it. */
export const ReplayUsage = ArgsUsage;

export interface ReplayArgs {
  /** The engagement file: the first word that is not a flag or a flag's value. */
  spec: string;
  /** The case files, in the order given. */
  cases: string[];
  contract?: string;
  bindings: ReplayBinding[];
  repeat: number;
  /** Absent: the caller draws one. */
  seed?: number;
  maxUsd?: number;
  keep: boolean;
  json: boolean;
}

/** What replay declares. The shared reader in `args.ts` holds a command line to it. */
export const REPLAY: CommandDecl = {
  name: "replay",
  flags: [
    { name: "--contract", takes: "text" },
    { name: "--model", takes: "text", many: true },
    { name: "--binding", takes: "text", many: true },
    { name: "--repeat", takes: "whole", range: [1, 1000] },
    { name: "--seed", takes: "whole", range: [0, MAX_SEED] },
    { name: "--max-usd", takes: "dollars" },
    { name: "--keep" },
    { name: "--json" },
  ],
  words: { least: 2, most: Infinity, what: "an engagement file and at least one case file" },
  usage:
    "percheron replay   <engagement.yaml> <case.json>... [--contract <file>] [--model <model>[,<model>...]]... [--binding <adapter>[/<model>]]... [--repeat <n>] [--seed <n>] [--max-usd <n>] [--keep] [--json]   (run a recorded dispatch again, with another contract or model if named, then the checks that follow its step; several models or bindings, or --repeat, give a table per case: passed, spend, turns, seconds, first failing check; every run is a real agent run, off the ledger; --max-usd is a ceiling over all of them: a run that could pass it, and every run after, is not started, and it is refused for a case without a dollar limit or an adapter that does not stop a task at its limit; a flag replay cannot read is refused with exit 2 before anything runs; only an adapter that declares detachedWorkspaces, today local-subagent)",
};

export function replayArgs(args: readonly string[]): ReplayArgs {
  const a = parseArgs(REPLAY, args);
  const [spec, ...cases] = a.words as [string, ...string[]];
  const repeat = a.number("--repeat") ?? 1;
  const seed = a.number("--seed");
  const maxUsd = a.number("--max-usd");
  let bindings: ReplayBinding[];
  try {
    bindings = bindingsNamed(a.all("--model"), a.all("--binding"));
  } catch (err) {
    throw new ReplayUsage((err as Error).message.replace(/^replay: /, ""));
  }
  const contract = a.text("--contract");
  return {
    spec,
    cases,
    ...(contract !== undefined ? { contract } : {}),
    bindings,
    repeat,
    ...(seed !== undefined ? { seed } : {}),
    ...(maxUsd !== undefined ? { maxUsd } : {}),
    keep: a.has("--keep"),
    json: a.has("--json"),
  };
}
