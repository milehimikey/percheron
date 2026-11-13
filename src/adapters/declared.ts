/**
 * What each registered adapter guarantees, as a pure function of its spec
 * config block. One source of truth with two readers: the adapter's own
 * `info().guarantees` (authoritative at controller start) and the spec loader
 * (so `percheron validate` can refuse a spec without building anything).
 *
 * Every entry states what the code DOES. Raising a level here without the
 * implementation behind it is the one lie the controller cannot detect.
 */

import type { AdapterGuarantees } from "../contracts/adapter.js";
import { READ_ONLY_TOOLS } from "./headless.js";

/**
 * Tools that can change files. A read-only grant containing one is not read-only, scoped or
 * not, with one exception: the git commands that only look, spelled exactly as the default
 * grant spells them (`READ_ONLY_TOOLS`).
 */
const WRITE_CAPABLE = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"];

/**
 * local-subagent: headless Claude Code flags carry every limit (harness);
 * read-only is a tool grant without write-capable tools beyond the git commands
 * that only look (harness), unless the spec's `readOnlyTools` adds one, in which
 * case nothing stops a write.
 * Confinement is deny rules (preventive, partial: a Node script or a gradle
 * task is not a file tool) PLUS the main-checkout sweep, so the guarantee
 * rests on the sweep and is declared as one.
 */
export function localSubagentGuarantees(cfg: { readOnlyTools?: unknown; confine?: unknown } = {}): AdapterGuarantees {
  const tools = Array.isArray(cfg.readOnlyTools) ? (cfg.readOnlyTools as unknown[]).map(String) : undefined;
  // Scoped or not: a path scope the spec writes may well be the workspace. The
  // adapter's own grant to the task's artifacts dir is added outside this list.
  const writes = tools?.some((t) => !READ_ONLY_TOOLS.includes(t.trim()) && WRITE_CAPABLE.includes(t.replace(/\(.*$/s, "").trim())) ?? false;
  return {
    readOnly: writes ? "none" : "harness",
    budgetUsd: "harness",
    maxTurns: "harness",
    deadline: "harness",
    cancel: true,
    workspaceConfinement: cfg.confine === false ? "none" : "sweep",
  };
}

/**
 * sandbox: the same headless flags inside the sandbox (harness), a kill at
 * the deadline from outside (harness), and the sandbox itself as the fence:
 * the agent has no path to the controller's checkout.
 */
export function sandboxGuarantees(cfg: { readOnlyTools?: unknown } = {}): AdapterGuarantees {
  return { ...localSubagentGuarantees({ readOnlyTools: cfg.readOnlyTools }), workspaceConfinement: "harness" };
}

/**
 * t3: one T3 Code thread per node, verification as its subagents, driven
 * through the `t3` CLI, which takes no budget or turn flag and has no stop
 * command; T3 has no read-only mode. Read-only and confinement are kept by
 * sweeps after the step ends; the deadline is the controller's sweep; budget
 * and turns are not kept at all, and spend is not reported. See
 * src/adapters/t3.ts.
 */
export const T3_GUARANTEES: AdapterGuarantees = {
  readOnly: "sweep",
  budgetUsd: "none",
  maxTurns: "none",
  deadline: "sweep",
  cancel: false,
  workspaceConfinement: "sweep",
};

export function t3Guarantees(cfg: { confine?: unknown } = {}): AdapterGuarantees {
  return { ...T3_GUARANTEES, workspaceConfinement: cfg.confine === false ? "none" : "sweep" };
}

/** The guarantees of a registered adapter id under this config, or null for an id this build does not know. */
export function declaredGuarantees(id: string, cfg: Record<string, unknown> = {}): AdapterGuarantees | null {
  switch (id) {
    case "local-subagent":
      return localSubagentGuarantees(cfg);
    case "sandbox":
      return sandboxGuarantees(cfg);
    case "t3":
      return t3Guarantees(cfg);
    default:
      return null;
  }
}
