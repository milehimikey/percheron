/**
 * A command line, read strictly against what the command declares.
 *
 * A flag that is misread changes what a command does: a ceiling that was not
 * understood is no ceiling, a `--by` that was dropped signs a ruling as
 * somebody else. So nothing here is guessed or passed over. Each command
 * declares its flags (name, switch or value, once or many times, text or
 * number) and its words, and a line that does not fit is refused with
 * `ArgsUsage` before the command does anything:
 *
 *   - a flag the command does not have;
 *   - a flag that takes a value and has none: it is the last word, the next
 *     word is another flag, or the value is empty;
 *   - a flag that takes one value, given twice;
 *   - a value given to a switch (`--json=true`);
 *   - a number that is not one, or is out of range;
 *   - two flags the command declares it cannot take together, because they
 *     contradict each other or one would make the other do nothing;
 *   - a word that begins with a dash that is not the one on the keyboard
 *     (an en dash, an em dash, a minus sign): a flag pasted from a document;
 *   - a required flag that is absent, and too few or too many words.
 *
 * A value is written `--flag value` or `--flag=value`; both mean the same for
 * every flag that takes one. After a flag that takes a value, the next word
 * is that value unless it looks like a flag: one or two dashes and then a
 * letter. So `--feedback "- add tests"`, `--reason "-1 was wrong"` and
 * `--count -5` are values, and `--reason --done` is a reason that was left
 * out. A value that does look like a flag is written with the equals sign:
 * `--reason=--done`. Anywhere else, a word that begins with `-` is a flag.
 */

/** The command line cannot be read as this command. The CLI exits 2 on it. */
export class ArgsUsage extends Error {}

export interface FlagDecl {
  /** As typed, with its dashes: `--reason`. */
  name: string;
  /**
   * What the flag's value is. Absent: a switch, which takes none.
   * `whole` is a whole number within `range`; `dollars` a number above zero,
   * written with digits and at most one point.
   */
  takes?: "text" | "whole" | "dollars";
  /** For `whole`: the least and the most it may be. */
  range?: readonly [number, number];
  /** The flag may be given more than once. Only for a flag that takes a value. */
  many?: boolean;
  /** The command cannot run without it. */
  required?: boolean;
}

export interface CommandDecl {
  /** The subcommand, as typed. */
  name: string;
  flags: readonly FlagDecl[];
  /**
   * The words that are not flags or flags' values, the engagement file
   * first: how many there may be, and what they are, for the refusal
   * (`<name> needs <what>`).
   */
  words: { least: number; most: number; what: string };
  /**
   * Flags that are not given together: any two of a group on one command
   * line are refused, naming both, with `why`. For flags that contradict
   * each other, and for a flag that another would leave with nothing to do.
   */
  excludes?: ReadonlyArray<{ flags: readonly string[]; why: string }>;
  /** The command's usage line, as `percheron` with no command prints it. */
  usage: string;
}

/** A command line that fits its declaration. Asking for a flag the command did not declare throws: it is a bug, not a usage error. */
export interface Args {
  /** The words that are not flags or flags' values, in the order given. */
  words: string[];
  /** Whether a switch was given. */
  has(name: string): boolean;
  /** The value of a text flag; undefined when it was not given. */
  text(name: string): string | undefined;
  /** Every value of a text flag, in the order given. */
  all(name: string): string[];
  /** The value of a number flag; undefined when it was not given. */
  number(name: string): number | undefined;
}

/** Where a flag or a word may stand, a word that begins with a dash is a flag; a lone dash is a word, as it is to every other tool. */
const isFlag = (word: string): boolean => word.startsWith("-") && word !== "-";
/** Where a flag's value is due: what is a flag, and so not the value. One or two dashes and then a letter. */
const looksLikeFlag = (word: string): boolean => /^--?[A-Za-z]/.test(word);
/** A dash that is not the keyboard's: hyphens, en and em dashes and their kin, and the minus sign. */
const ODD_DASH = /^(?!-)[\p{Pd}\u2212]/u;
const ODD_DASHES = /^(?:(?!-)[\p{Pd}\u2212])+/u;
const oddDash = (word: string): ArgsUsage => {
  const char = word.codePointAt(0)!;
  return new ArgsUsage(`"${word}" begins with a dash that is not "-" (U+${char.toString(16).toUpperCase().padStart(4, "0")}): it looks like a flag typed with the wrong dash; type it with "-"`);
};

function numberOf(flag: FlagDecl, text: string): number {
  if (flag.takes === "whole") {
    const [least, most] = flag.range ?? [0, Number.MAX_SAFE_INTEGER];
    if (!/^\d+$/.test(text) || Number(text) < least || Number(text) > most) throw new ArgsUsage(`${flag.name} takes a whole number from ${least} to ${most}, not "${text}"`);
    return Number(text);
  }
  if (!(/^\d+(\.\d+)?$/.test(text) && Number.isFinite(Number(text)) && Number(text) > 0)) {
    throw new ArgsUsage(`${flag.name} takes a number of dollars above zero, such as 8 or 2.50, not "${text}"`);
  }
  return Number(text);
}

export function parseArgs(command: CommandDecl, args: readonly string[]): Args {
  const declared = new Map(command.flags.map((f) => [f.name, f]));
  const values = new Map<string, string[]>();
  const switches = new Set<string>();
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (ODD_DASH.test(arg)) throw oddDash(arg);
    if (!isFlag(arg)) {
      words.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg : arg.slice(0, eq);
    const flag = declared.get(name);
    if (!flag) {
      const has = command.flags.length ? `it has ${command.flags.map((f) => f.name).join(", ")}` : "it takes no flags";
      throw new ArgsUsage(`${command.name} has no flag "${name}" (${has})`);
    }
    if (!flag.takes) {
      if (eq >= 0) throw new ArgsUsage(`${name} takes no value, and "${arg}" gives it one`);
      switches.add(name);
      continue;
    }
    let value: string | undefined;
    let hint = "";
    if (eq >= 0) {
      value = arg.slice(eq + 1);
    } else {
      const next = args[i + 1];
      // The next word is this flag's value unless it looks like a flag itself, in the keyboard's dash or another.
      if (next !== undefined && /^\p{L}/u.test(next.replace(ODD_DASHES, "")) && ODD_DASH.test(next)) throw oddDash(next);
      if (next !== undefined && !looksLikeFlag(next)) {
        value = next;
        i++;
      } else if (next !== undefined) {
        hint = `: "${next}" after it reads as a flag (a value that looks like a flag is written ${name}=<value>)`;
      }
    }
    if (value === undefined || value === "") throw new ArgsUsage(`${name} needs a value and has none${hint}`);
    const given = values.get(name) ?? [];
    if (given.length && !flag.many) throw new ArgsUsage(`${name} is given twice ("${given[0]}" and "${value}"), and it takes one value`);
    if (flag.takes !== "text") numberOf(flag, value);
    values.set(name, [...given, value]);
  }
  if (words.length < command.words.least) throw new ArgsUsage(`${command.name} needs ${command.words.what}`);
  if (words.length > command.words.most) {
    throw new ArgsUsage(`${command.name} takes ${command.words.what}, and "${words[command.words.most]}" is one word too many (a value that holds spaces is quoted)`);
  }
  for (const group of command.excludes ?? []) {
    const given = group.flags.filter((f) => values.has(f) || switches.has(f));
    if (given.length > 1) throw new ArgsUsage(`${given[0]} and ${given[1]} are both given: ${group.why}`);
  }
  for (const f of command.flags) {
    if (f.required && !values.has(f.name) && !switches.has(f.name)) throw new ArgsUsage(`${command.name} needs ${f.name}${f.takes ? " <value>" : ""}`);
  }

  const flagOf = (name: string, kind: "switch" | "text" | "number"): FlagDecl => {
    const flag = declared.get(name);
    const is = !flag ? undefined : !flag.takes ? "switch" : flag.takes === "text" ? "text" : "number";
    if (is !== kind) throw new Error(`${command.name}: ${name} is read as a ${kind} flag, and the command ${is ? `declares it a ${is} flag` : "does not declare it"}`);
    return flag!;
  };
  return {
    words,
    has: (name) => switches.has(flagOf(name, "switch").name),
    text: (name) => values.get(flagOf(name, "text").name)?.[0],
    all: (name) => values.get(flagOf(name, "text").name) ?? [],
    number: (name) => {
      const flag = flagOf(name, "number");
      const text = values.get(name)?.[0];
      return text === undefined ? undefined : numberOf(flag, text);
    },
  };
}
