/**
 * What every adapter that runs headless Claude Code shares: the prompt an
 * agent is started with, the flags that carry its limits, and how its JSON
 * result is read. Where the process runs (a worktree, a container, a hosted
 * sandbox) is the adapter's business; what it is told and how its answer is
 * judged is the same everywhere.
 */

import type { TaskRequest, TaskResult } from "../contracts/adapter.js";
import type { ExitKind } from "../contracts/core.js";
import { EXIT_KINDS } from "../contracts/core.js";

/**
 * The agent's closing declaration, `{"exit": <kind>, "summary": "<one
 * sentence>"}`: the LAST object in the text that parses as JSON and names a
 * legal exit. A real parse, not a brace-free regex: summaries legitimately
 * contain braces (`GET /api/neighbors/{id}/account`), and a regex that
 * excluded them turned an honest `done` into a `failed` retry (rerun
 * benchmark, my-account round 0). Null when no declaration is found, which
 * the caller treats as `failed`.
 */
export function parseExitDeclaration(text: string): { exit: ExitKind; summary?: string } | null {
  // lastIndexOf treats a negative fromIndex as 0, so a hit at index 0 must end the scan explicitly.
  for (let at = text.lastIndexOf('"exit"'); at >= 0; at = at > 0 ? text.lastIndexOf('"exit"', at - 1) : -1) {
    for (let start = text.lastIndexOf("{", at); start >= 0; start = start > 0 ? text.lastIndexOf("{", start - 1) : -1) {
      for (let end = text.indexOf("}", at); end >= 0; end = text.indexOf("}", end + 1)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text.slice(start, end + 1));
        } catch {
          continue; // not closed yet: try the next brace
        }
        const obj = parsed as { exit?: unknown; summary?: unknown };
        if (typeof obj.exit === "string" && (EXIT_KINDS as readonly string[]).includes(obj.exit)) {
          return {
            exit: obj.exit as ExitKind,
            ...(typeof obj.summary === "string" ? { summary: obj.summary } : {}),
          };
        }
        break; // parsed, but not a declaration: a wider start cannot help from this one
      }
    }
  }
  return null;
}

/** The instructions a task starts with. `artifactsDir` is where the agent writes its deliverables, as the agent sees it. */
export function agentPrompt(request: TaskRequest, artifactsDir: string): string {
  const lines = [
    `You are the "${request.role}" worker for work node "${request.context.key}".`,
    request.context.title ? `Node title: ${request.context.title}` : "",
    "",
    `Your role contract (read it FIRST and follow it exactly): ${request.contractRef}`,
    request.context.briefRefs.length
      ? `Then read, in order: ${request.context.briefRefs.join(", ")}`
      : "",
    Object.keys(request.context.facts).length
      ? `Facts: ${Object.entries(request.context.facts)
          .map(([k, v]) => `${k}=${v}`)
          .join("; ")}`
      : "",
    request.readOnly
      ? "You are READ-ONLY: report, never modify."
      : "Work only inside the current directory (your workspace). Writes anywhere else are denied by the harness and swept afterwards; a stray write fails the task.",
    "",
    `Deliverables — write each as a file in ${artifactsDir}:`,
    ...request.produces.map((kind) => `  - ${kind}: ${artifactsDir}/${kind}.md`),
    "",
    'Your FINAL message must be exactly one JSON object, nothing else:',
    '{"exit":"done"|"handoff"|"blocked"|"failed","summary":"<one sentence>"}',
  ];
  return lines.filter((l) => l !== "").join("\n");
}

/**
 * What a read-only task may use by default: reading, searching, and the git
 * commands that only look. A reviewer's contract tells it to read the diff;
 * without these it cannot, and says so instead of reviewing (cloud rerun,
 * 2026-11-18). Each is a prefix rule: `git diff` and what follows it, nothing else.
 */
export const READ_ONLY_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
  "Bash(git status:*)",
  "Bash(git merge-base:*)",
  "Bash(git rev-parse:*)",
  "Bash(git ls-files:*)",
];

/** The headless flags for one task, after the binary name. */
export function headlessArgs(request: TaskRequest, opts: { prompt: string; tools: string[]; model?: string; artifactsDir: string }): string[] {
  const limits = request.limits;
  // A read-only task still has to hand in its deliverable. It may write under its artifacts
  // directory and nowhere else: without this rule a reviewer in a clean environment (a
  // sandbox, a new machine) is denied its own findings file, and every review reads as failed.
  // `//` is how a permission rule spells an absolute path.
  const tools = request.readOnly ? [...opts.tools, `Edit(/${opts.artifactsDir.replace(/\/+$/, "")}/**)`] : opts.tools;
  return [
    "-p",
    opts.prompt,
    "--output-format",
    "json",
    "--allowedTools",
    tools.join(","),
    ...(request.readOnly ? [] : ["--permission-mode", "acceptEdits"]),
    // Nobody answers prompts here: deny, tell the agent not to retry.
    "--permission-prompts",
    "none",
    ...(opts.model ? ["--model", opts.model] : []),
    "--add-dir",
    opts.artifactsDir,
    ...(limits?.usd !== undefined ? ["--max-budget-usd", limits.usd.toFixed(2)] : []),
    ...(limits?.maxTurns !== undefined ? ["--max-turns", String(limits.maxTurns)] : []),
  ];
}

/**
 * Read the headless JSON result: the exit the agent declared, the limits the
 * harness stopped it at (named), and what it spent. Null while the output is
 * empty or not yet whole.
 */
export function parseHeadlessResult(raw: string, limits?: TaskRequest["limits"]): Pick<TaskResult, "exit" | "spend" | "turns" | "violations" | "summary"> | null {
  if (!raw.trim()) return null;
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null; // still streaming
  }
  // The agent's own last message carries {"exit": ...}; find it in `result`.
  const declared = parseExitDeclaration(String(doc["result"] ?? ""));
  let exit: ExitKind = declared?.exit ?? "failed";
  // The agent's closing sentence, cut to a length a record can carry.
  const summary = declared?.summary?.replace(/\s+/g, " ").trim().slice(0, 500);
  if (doc["is_error"] === true) exit = "failed";

  // Limit hits are the harness's stops, named (subtype per the SDK result
  // schema: error_max_turns / error_max_budget_usd).
  const violations: string[] = [];
  const subtype = String(doc["subtype"] ?? "");
  if (subtype === "error_max_turns") {
    violations.push(`max-turns: run stopped at ${doc["num_turns"] ?? "?"} turns (limit ${limits?.maxTurns ?? "?"})`);
  } else if (subtype === "error_max_budget_usd") {
    violations.push(`max-budget-usd: run stopped at $${Number(doc["total_cost_usd"] ?? 0).toFixed(2)} (limit $${limits?.usd?.toFixed(2) ?? "?"})`);
  }
  const spend: TaskResult["spend"] = {};
  if (typeof doc["total_cost_usd"] === "number") spend.usd = doc["total_cost_usd"];
  if (typeof doc["duration_ms"] === "number") spend.wallClockMs = doc["duration_ms"];
  const turns = typeof doc["num_turns"] === "number" ? { turns: doc["num_turns"] } : {};
  return { exit, spend, ...turns, ...(violations.length ? { violations } : {}), ...(summary ? { summary } : {}) };
}
