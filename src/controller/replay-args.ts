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
 */

import { bindingsNamed, MAX_SEED } from "./replay.js";
import type { ReplayBinding } from "./replay.js";

/** The command line cannot be read as a replay. The CLI exits 2 on it. */
export class ReplayUsage extends Error {}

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

/** Flags that take a value, and whether they may be given more than once. */
const VALUED: Record<string, { many: boolean }> = {
  "--contract": { many: false },
  "--model": { many: true },
  "--binding": { many: true },
  "--repeat": { many: false },
  "--seed": { many: false },
  "--max-usd": { many: false },
};
const SWITCHES = ["--keep", "--json"];

export function replayArgs(args: readonly string[]): ReplayArgs {
  const values = new Map<string, string[]>();
  const switches = new Set<string>();
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-") || arg === "-") {
      words.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg : arg.slice(0, eq);
    if (SWITCHES.includes(name)) {
      if (eq >= 0) throw new ReplayUsage(`${name} takes no value, and "${arg}" gives it one`);
      switches.add(name);
      continue;
    }
    const known = VALUED[name];
    if (!known) throw new ReplayUsage(`replay has no flag "${name}" (it has ${[...Object.keys(VALUED), ...SWITCHES].join(", ")})`);
    let value: string | undefined;
    if (eq >= 0) {
      value = arg.slice(eq + 1);
    } else {
      const next = args[i + 1];
      // The next word is this flag's value unless it is a flag itself.
      if (next !== undefined && !(next.startsWith("-") && next !== "-")) {
        value = next;
        i++;
      }
    }
    if (value === undefined || value === "") throw new ReplayUsage(`${name} needs a value and has none`);
    const given = values.get(name) ?? [];
    if (given.length && !known.many) throw new ReplayUsage(`${name} is given twice ("${given[0]}" and "${value}"), and it takes one value`);
    values.set(name, [...given, value]);
  }
  const [spec, ...cases] = words;
  if (!spec || cases.length === 0) throw new ReplayUsage("replay needs an engagement file and at least one case file");

  const one = (name: string) => values.get(name)?.[0];
  const whole = (name: string, least: number, most: number): number | undefined => {
    const text = one(name);
    if (text === undefined) return undefined;
    if (!/^\d+$/.test(text) || Number(text) < least || Number(text) > most) throw new ReplayUsage(`${name} takes a whole number from ${least} to ${most}, not "${text}"`);
    return Number(text);
  };
  const repeat = whole("--repeat", 1, 1000) ?? 1;
  const seed = whole("--seed", 0, MAX_SEED);
  const ceiling = one("--max-usd");
  if (ceiling !== undefined && !(/^\d+(\.\d+)?$/.test(ceiling) && Number.isFinite(Number(ceiling)) && Number(ceiling) > 0)) {
    throw new ReplayUsage(`--max-usd takes a number of dollars above zero, such as 8 or 2.50, not "${ceiling}"`);
  }
  let bindings: ReplayBinding[];
  try {
    bindings = bindingsNamed(values.get("--model") ?? [], values.get("--binding") ?? []);
  } catch (err) {
    throw new ReplayUsage((err as Error).message.replace(/^replay: /, ""));
  }
  const contract = one("--contract");
  return {
    spec,
    cases,
    ...(contract !== undefined ? { contract } : {}),
    bindings,
    repeat,
    ...(seed !== undefined ? { seed } : {}),
    ...(ceiling !== undefined ? { maxUsd: Number(ceiling) } : {}),
    keep: switches.has("--keep"),
    json: switches.has("--json"),
  };
}
