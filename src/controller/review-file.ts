/**
 * The review file: how a person rules on many decisions in one sitting.
 * `percheron decisions --template` writes one; `percheron rule-batch` reads
 * it back. Plain YAML, so it can be filled in an editor or a pull request.
 */

import { parse as parseYaml } from "yaml";

import type { RulingInput } from "./controller.js";
import type { DecisionState } from "./decisions.js";

type Queued = DecisionState & { consumers: number; orphaned?: boolean };

/** A review file: every waiting decision as a YAML entry with its context in comments and an empty `ruling`. */
export function reviewTemplate(name: string, waiting: Queued[]): string {
  const q = (v: string) => JSON.stringify(v);
  const lines = [
    `# Review file for ${name}: ${waiting.length} decision(s) awaiting a ruling.`,
    "# Fill in `ruling` on the ones you want to rule on, then:",
    "#   percheron rule-batch <engagement.yaml> <this file> --dry-run    (shows what would rerun)",
    "#   percheron rule-batch <engagement.yaml> <this file>",
    "#",
    "#   ruling: confirm | except | overrule",
    "#   choice: <option id>     overrule with one of the options listed",
    "#   own: \"<your option>\"   overrule with an option of your own",
    "#   reason: \"<why>\"        required for except and overrule",
    "#   classWide: true         make this ruling a precedent for its class",
    "# An entry with an empty ruling is skipped and stays in the queue.",
    "by: operator",
    "rulings:",
  ];
  for (const d of waiting) {
    const r = d.record;
    lines.push(
      `  - decision: ${q(r.ref.id)}`,
      `    # class ${r.class} · ${r.reversibility} to undo · confidence ${r.confidence} · consumed by ${d.consumers} node(s)`,
      `    # Q: ${r.question}`,
      ...r.options.map((o) => `    # ${o.id === r.choice ? "*" : " "} ${o.id}: ${o.text}`),
      `    # basis: ${r.basis.map((b) => b.cite).join("; ")}`,
      ...(r.wrongIf ? [`    # wrong if: ${r.wrongIf}`] : []),
      "    ruling:",
      "",
    );
  }
  return lines.join("\n") + "\n";
}

/** Read a review file into rulings. Every problem is reported; nothing is guessed. */
export function parseReviewFile(text: string): { inputs: Array<RulingInput & { decision: string }>; skipped: number; problems: string[] } {
  const problems: string[] = [];
  const inputs: Array<RulingInput & { decision: string }> = [];
  let skipped = 0;
  const doc = parseYaml(text) as Record<string, unknown> | null;
  const list = doc && typeof doc === "object" ? doc["rulings"] : undefined;
  if (!Array.isArray(list)) return { inputs, skipped, problems: ["the review file needs a `rulings` list"] };
  const by = typeof doc?.["by"] === "string" ? (doc["by"] as string) : undefined;
  const outcomes: Record<string, RulingInput["outcome"]> = { confirm: "confirm", except: "confirm-with-exception", overrule: "overrule" };
  list.forEach((raw, i) => {
    const e = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const at = typeof e["decision"] === "string" ? (e["decision"] as string) : `rulings[${i}]`;
    for (const k of Object.keys(e)) if (!["decision", "ruling", "choice", "own", "reason", "classWide"].includes(k)) problems.push(`${at}: unknown key "${k}"`);
    if (typeof e["decision"] !== "string") return void problems.push(`${at}: missing \`decision\``);
    if (e["ruling"] === null || e["ruling"] === undefined || e["ruling"] === "") return void (skipped += 1);
    const outcome = outcomes[String(e["ruling"])];
    if (!outcome) return void problems.push(`${at}: ruling must be confirm, except or overrule`);
    if (outcome !== "overrule" && (e["choice"] !== undefined || e["own"] !== undefined)) return void problems.push(`${at}: \`choice\` and \`own\` belong to an overrule`);
    inputs.push({
      decision: e["decision"] as string,
      outcome,
      ...(typeof e["choice"] === "string" ? { replacementChoice: e["choice"] } : {}),
      ...(typeof e["own"] === "string" ? { replacementText: e["own"] } : {}),
      ...(typeof e["reason"] === "string" ? { reason: e["reason"] } : {}),
      ...(e["classWide"] === true ? { effect: "class-in-scope" as const } : {}),
      ...(by ? { by } : {}),
    });
  });
  return { inputs, skipped, problems };
}

