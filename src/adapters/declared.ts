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

/** Tools that can change files. A read-only grant containing one (unscoped) is not read-only. */
const WRITE_CAPABLE = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"];

/**
 * local-subagent: headless Claude Code flags carry every limit (harness);
 * read-only is a tool grant without write-capable tools (harness), unless the
 * spec's `readOnlyTools` adds one, in which case nothing stops a write.
 * Confinement is deny rules (preventive, partial: a Node script or a gradle
 * task is not a file tool) PLUS the main-checkout sweep, so the guarantee
 * rests on the sweep and is declared as one.
 */
export function localSubagentGuarantees(cfg: { readOnlyTools?: unknown; confine?: unknown } = {}): AdapterGuarantees {
  const tools = Array.isArray(cfg.readOnlyTools) ? (cfg.readOnlyTools as unknown[]).map(String) : undefined;
  // Scoped or not: a path scope the spec writes may well be the workspace. The
  // adapter's own grant to the task's artifacts dir is added outside this list.
  const writes = tools?.some((t) => WRITE_CAPABLE.includes(t.replace(/\(.*$/s, "").trim())) ?? false;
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

/** The guarantees of a registered adapter id under this config, or null for an id this build does not know. */
export function declaredGuarantees(id: string, cfg: Record<string, unknown> = {}): AdapterGuarantees | null {
  switch (id) {
    case "local-subagent":
      return localSubagentGuarantees(cfg);
    case "sandbox":
      return sandboxGuarantees(cfg);
    default:
      return null;
  }
}
