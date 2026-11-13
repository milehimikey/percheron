/**
 * Guarantees the spec depends on, against the guarantees the bound adapters
 * declare. One check, run twice: by the loader against the static
 * declarations (`percheron validate`), and by the controller against each
 * live adapter's `info().guarantees` before anything is dispatched. A spec
 * that would need a guarantee an adapter does not keep is refused, or
 * accepted in so many words, never silently weakened:
 *
 *   - declared "harness": nothing to say;
 *   - "sweep": a WARNING unless the role accepts it (`accept: { <g>: sweep }`);
 *   - "none": an ERROR. For the limits (budgetUsd, maxTurns) a role may
 *     accept even that (`accept: { <g>: none }`): the spec then says, where
 *     the reader can see it, that the cap does not bind this role. Read-only
 *     cannot be accepted away: a reviewer that can edit what it reviews is
 *     not a reviewer.
 *
 * The controller supplies a deadline sweep for any adapter that cannot stop
 * a task, so the effective deadline is never below "sweep".
 */

import { ACCEPTABLE_GUARANTEES, ENFORCEMENT_ORDER } from "../contracts/adapter.js";
import type { AcceptableGuarantee, AdapterGuarantees, Enforcement } from "../contracts/adapter.js";
import type { SpecIssue } from "./spec-loader.js";
import type { EngagementSpec } from "./spec.js";

/** What the controller adds on top of the declaration: its own deadline sweep. */
export function effectiveGuarantees(g: AdapterGuarantees): AdapterGuarantees {
  return { ...g, deadline: g.deadline === "harness" ? "harness" : "sweep" };
}

/** True when `level` is at least as strong as `floor`. */
export function atLeast(level: Enforcement, floor: Enforcement): boolean {
  return ENFORCEMENT_ORDER.indexOf(level) <= ENFORCEMENT_ORDER.indexOf(floor);
}

type Needs = Map<AcceptableGuarantee, string>;

/** Per role: each guarantee the spec depends on, with the spec path that asks for it. */
export function requiredGuarantees(spec: Pick<EngagementSpec, "pipeline" | "budgets">): Map<string, Needs> {
  const out = new Map<string, Needs>();
  const need = (role: string, g: AcceptableGuarantee, path: string) => {
    const m = out.get(role) ?? new Map<AcceptableGuarantee, string>();
    if (!m.has(g)) m.set(g, path);
    out.set(role, m);
  };
  const b = spec.budgets;
  spec.pipeline.steps.forEach((s, i) => {
    if (s.kind !== "agent" && s.kind !== "judge") return;
    // A judge task is always dispatched read-only.
    if (s.kind === "judge") need(s.role, "readOnly", `pipeline.steps[${i}]`);
    else if (s.readOnly) need(s.role, "readOnly", `pipeline.steps[${i}].readOnly`);
    // perNode headroom rides into every dispatch as the task's usd ceiling.
    if (b?.perTask?.usd !== undefined) need(s.role, "budgetUsd", "policy.budgets.perTask.usd");
    else if (b?.perNodeUsd !== undefined) need(s.role, "budgetUsd", "policy.budgets.perNode.usd");
    if (b?.perTask?.maxTurns !== undefined) need(s.role, "maxTurns", "policy.budgets.perTask.maxTurns");
    if (b?.perTask?.timeoutMs !== undefined) need(s.role, "deadline", "policy.budgets.perTask.wallClock");
  });
  return out;
}

const WHAT: Record<AcceptableGuarantee, Record<"sweep" | "none", string>> = {
  readOnly: {
    sweep: "a write is not prevented; it is found after the task, undone, and the task fails with `read-only-write`",
    none: "nothing stops the task from changing its workspace",
  },
  budgetUsd: {
    sweep: "the cap is not a stop; spend is compared with it only when the task is collected, after any overrun",
    none: "the adapter neither stops at the cap nor reports spend to check it against",
  },
  maxTurns: {
    sweep: "the turn cap is checked only when the task is collected",
    none: "nothing counts or stops the task's turns",
  },
  deadline: {
    sweep: "the adapter cannot stop a task: at the deadline the controller fails it with `timeout` and ignores what it produces later, while it keeps running",
    none: "nothing watches the clock",
  },
};

/**
 * The issues for a spec, given each role's adapter id and declared
 * guarantees (null: not known here, checked when the adapter is built).
 */
export function checkGuarantees(
  spec: Pick<EngagementSpec, "pipeline" | "budgets" | "roles">,
  declared: (adapterId: string) => AdapterGuarantees | null,
): SpecIssue[] {
  const issues: SpecIssue[] = [];
  for (const [role, needs] of requiredGuarantees(spec)) {
    const binding = spec.roles[role];
    if (!binding) continue; // reported by the loader as an unbound role
    const g = declared(binding.adapter);
    if (!g) continue;
    const eff = effectiveGuarantees(g);
    for (const [name, path] of needs) {
      const level = eff[name];
      if (level === "harness") continue;
      const accepted = binding.accept?.[name];
      const at = `roles.${role}.adapter`;
      const asks = `${path} needs ${name} from role ${role}`;
      if (level === "sweep") {
        // Accepting "none" accepts anything stronger, sweep included.
        if (accepted && atLeast("sweep", accepted)) continue;
        issues.push({
          severity: "warning",
          path: at,
          message: `${asks}, and ${binding.adapter} keeps it by sweep only: ${WHAT[name].sweep}`,
          fix: `Add \`accept: { ${name}: sweep }\` to roles.${role} to say so in the spec, or bind ${role} to an adapter that enforces ${name} in the harness.`,
        });
        continue;
      }
      // level === "none"
      if (name === "readOnly") {
        issues.push({
          severity: "error",
          path: at,
          message: `${asks}, and ${binding.adapter} does not enforce read-only at all: ${WHAT[name].none}`,
          fix: `Bind ${role} to an adapter that enforces read-only (local-subagent with its default readOnlyTools, or sandbox), or remove write-capable tools from its readOnlyTools.`,
        });
        continue;
      }
      if (accepted === "none") continue;
      issues.push({
        severity: "error",
        path: at,
        message: `${asks}, and ${binding.adapter} does not enforce ${name}: ${WHAT[name].none}`,
        fix: `Bind ${role} to an adapter that enforces ${name}, remove ${path}, or add \`accept: { ${name}: none }\` to roles.${role} to state that the cap does not bind it.`,
      });
    }
  }
  return issues;
}

/** One role's guarantees as `percheron validate` reports them. */
export interface RoleGuarantees {
  adapter: string;
  /** Declared by the adapter, raised where the controller adds its own sweep. Null: unknown until the adapter is built. */
  effective: AdapterGuarantees | null;
  /** The guarantees this spec depends on from the role. */
  needs: AcceptableGuarantee[];
  accept?: Partial<Record<AcceptableGuarantee, "sweep" | "none">>;
  /** True where the controller, not the adapter, supplies the deadline. */
  controllerDeadline?: boolean;
}

export function roleGuarantees(
  spec: Pick<EngagementSpec, "pipeline" | "budgets" | "roles">,
  declared: (adapterId: string) => AdapterGuarantees | null,
): Record<string, RoleGuarantees> {
  const needs = requiredGuarantees(spec);
  const out: Record<string, RoleGuarantees> = {};
  for (const [role, b] of Object.entries(spec.roles)) {
    const g = declared(b.adapter);
    out[role] = {
      adapter: b.adapter,
      effective: g ? effectiveGuarantees(g) : null,
      needs: [...(needs.get(role)?.keys() ?? [])],
      ...(b.accept ? { accept: b.accept } : {}),
      ...(g && g.deadline !== "harness" ? { controllerDeadline: true } : {}),
    };
  }
  return out;
}

/** One line per role. A `*` marks a guarantee the spec depends on. */
export function formatRoleGuarantees(table: Record<string, RoleGuarantees>): string {
  return Object.entries(table)
    .map(([role, r]) => {
      if (!r.effective) return `  ${role} → ${r.adapter}: guarantees unknown until the adapter is built`;
      const eff = r.effective;
      const parts = ACCEPTABLE_GUARANTEES.map((k) => {
        const star = r.needs.includes(k) ? "*" : "";
        const by = k === "deadline" && r.controllerDeadline ? " (controller)" : "";
        const acc = r.accept?.[k] ? ` [accepted: ${r.accept[k]}]` : "";
        return `${k}${star} ${eff[k]}${by}${acc}`;
      });
      parts.push(`cancel ${eff.cancel ? "yes" : "no"}`, `confinement ${eff.workspaceConfinement}`);
      return `  ${role} → ${r.adapter}: ${parts.join(", ")}`;
    })
    .join("\n");
}
