/**
 * Guarantees: every refusal and acceptance path, against the static
 * declarations (the loader, `percheron validate`) and against arbitrary
 * declarations (the check the controller runs on live adapters).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { AdapterGuarantees } from "../contracts/adapter.js";
import { declaredGuarantees, localSubagentGuarantees } from "../adapters/declared.js";
import { checkGuarantees, formatRoleGuarantees, requiredGuarantees } from "./guarantees.js";
import { validateSpecDocument } from "./spec-loader.js";
import type { EngagementSpec } from "./spec.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const HARNESS: AdapterGuarantees = { readOnly: "harness", budgetUsd: "harness", maxTurns: "harness", deadline: "harness", cancel: true, workspaceConfinement: "harness" };
/** An adapter that keeps read-only and the deadline by sweep and no caps at all: the shape every weak path needs. */
const WEAK: AdapterGuarantees = { readOnly: "sweep", budgetUsd: "none", maxTurns: "none", deadline: "sweep", cancel: false, workspaceConfinement: "sweep" };

function spec(opts: { budgets?: EngagementSpec["budgets"]; accept?: NonNullable<EngagementSpec["roles"][string]["accept"]>; judge?: boolean } = {}): EngagementSpec {
  return {
    name: "t",
    work: { provider: "fake", config: {} },
    roles: {
      implementer: { adapter: "strong" },
      reviewer: { adapter: "weak", ...(opts.accept ? { accept: opts.accept } : {}) },
    },
    pipeline: {
      entry: "implement",
      guards: { maxRounds: 2, maxHops: 10 },
      steps: [
        { id: "implement", kind: "agent", role: "implementer", contractRef: "c", produces: ["report"], on: { done: "review" } },
        opts.judge
          ? { id: "review", kind: "judge", role: "reviewer", contractRef: "c", rubrics: ["r"], rubricRefs: ["r"], on: { done: "node-done" } }
          : { id: "review", kind: "agent", role: "reviewer", contractRef: "c", produces: ["findings"], readOnly: true, on: { done: "node-done" } },
      ],
    },
    ...(opts.budgets ? { budgets: opts.budgets } : {}),
  };
}

const declared = (weak: AdapterGuarantees) => (id: string) => (id === "weak" ? weak : id === "strong" ? HARNESS : null);
const summary = (issues: ReturnType<typeof checkGuarantees>) => issues.map((i) => `${i.severity}:${i.message.match(/needs (\w+)/)?.[1]}`).sort();

test("requiredGuarantees: read-only steps and judges need readOnly; budgets need their limits from every agent role", () => {
  const r = requiredGuarantees(spec({ budgets: { perNodeUsd: 5, perTask: { maxTurns: 10, timeoutMs: 1000 } }, judge: true }));
  assert.deepEqual([...(r.get("reviewer")?.keys() ?? [])].sort(), ["budgetUsd", "deadline", "maxTurns", "readOnly"]);
  assert.deepEqual([...(r.get("implementer")?.keys() ?? [])].sort(), ["budgetUsd", "deadline", "maxTurns"]);
  assert.equal(r.get("reviewer")?.get("budgetUsd"), "policy.budgets.perNode.usd", "perNode headroom becomes each task's usd ceiling");
});

test("harness-enforced guarantees raise nothing", () => {
  assert.deepEqual(checkGuarantees(spec({ budgets: { perTask: { usd: 1, maxTurns: 5, timeoutMs: 10 } } }), () => HARNESS), []);
});

test("readOnly: sweep warns unless accepted; none is an error that cannot be accepted", () => {
  assert.deepEqual(summary(checkGuarantees(spec(), declared(WEAK))), ["warning:readOnly"]);
  assert.deepEqual(checkGuarantees(spec({ accept: { readOnly: "sweep" } }), declared(WEAK)), []);
  const none = { ...WEAK, readOnly: "none" as const };
  assert.deepEqual(summary(checkGuarantees(spec(), declared(none))), ["error:readOnly"]);
  assert.deepEqual(summary(checkGuarantees(spec({ accept: { readOnly: "sweep" } }), declared(none))), ["error:readOnly"]);
  // A judge is dispatched read-only whatever the spec says.
  assert.deepEqual(summary(checkGuarantees(spec({ judge: true }), declared(none))), ["error:readOnly"]);
});

test("budgetUsd / maxTurns: none is an error unless accepted as none; sweep warns unless accepted", () => {
  const budgets = { perTask: { usd: 1, maxTurns: 5 } };
  assert.deepEqual(summary(checkGuarantees(spec({ budgets, accept: { readOnly: "sweep" } }), declared(WEAK))), ["error:budgetUsd", "error:maxTurns"]);
  // Accepting sweep does not accept none.
  assert.deepEqual(summary(checkGuarantees(spec({ budgets, accept: { readOnly: "sweep", budgetUsd: "sweep", maxTurns: "sweep" } }), declared(WEAK))), ["error:budgetUsd", "error:maxTurns"]);
  assert.deepEqual(checkGuarantees(spec({ budgets, accept: { readOnly: "sweep", budgetUsd: "none", maxTurns: "none" } }), declared(WEAK)), []);
  const swept = { ...WEAK, budgetUsd: "sweep" as const, maxTurns: "sweep" as const };
  assert.deepEqual(summary(checkGuarantees(spec({ budgets, accept: { readOnly: "sweep" } }), declared(swept))), ["warning:budgetUsd", "warning:maxTurns"]);
  // Accepting none accepts anything stronger.
  assert.deepEqual(checkGuarantees(spec({ budgets, accept: { readOnly: "sweep", budgetUsd: "none", maxTurns: "sweep" } }), declared(swept)), []);
  // perNode alone is a usd ceiling too.
  assert.deepEqual(summary(checkGuarantees(spec({ budgets: { perNodeUsd: 3 }, accept: { readOnly: "sweep" } }), declared(WEAK))), ["error:budgetUsd"]);
});

test("deadline: the controller supplies the sweep, so none is a warning (sweep), and accepting it silences it", () => {
  const budgets = { perTask: { timeoutMs: 1000 } };
  const none = { ...WEAK, deadline: "none" as const };
  assert.deepEqual(summary(checkGuarantees(spec({ budgets, accept: { readOnly: "sweep" } }), declared(none))), ["warning:deadline"]);
  assert.deepEqual(checkGuarantees(spec({ budgets, accept: { readOnly: "sweep", deadline: "sweep" } }), declared(none)), []);
});

test("an adapter id the loader does not know is left to the controller", () => {
  assert.deepEqual(checkGuarantees(spec({ budgets: { perTask: { usd: 1 } } }), () => null), []);
});

test("loader: local-subagent with a write-capable readOnlyTools is refused for a read-only step", () => {
  const doc = (adapters: Record<string, unknown>, accept?: unknown) => ({
    specVersion: "0.2",
    engagement: { name: "t" },
    work: { provider: "em", config: {} },
    adapters,
    roles: { reviewer: { adapter: "local-subagent", ...(accept ? { accept } : {}) } },
    pipeline: {
      entry: "review",
      guards: { maxRounds: 2, maxHops: 10 },
      steps: [{ id: "review", kind: "agent", role: "reviewer", contract: "roles/reviewer.md", produces: ["findings"], readOnly: true, on: { done: "node-done" } }],
    },
  });
  const ok = validateSpecDocument(doc({ "local-subagent": {} }), { baseDir: repoRoot });
  assert.ok(ok.ok, JSON.stringify(ok.issues));
  assert.equal(ok.guarantees?.["reviewer"]?.effective?.readOnly, "harness");

  const looks = validateSpecDocument(doc({ "local-subagent": { readOnlyTools: ["Read", "Bash(git diff:*)"] } }), { baseDir: repoRoot });
  assert.ok(looks.ok, "a git command that only looks, as the default grant spells it, keeps read-only");

  const bad = validateSpecDocument(doc({ "local-subagent": { readOnlyTools: ["Read", "Bash(git commit:*)"] } }), { baseDir: repoRoot });
  assert.equal(bad.ok, false);
  const e = bad.issues.find((i) => i.severity === "error");
  assert.equal(e?.path, "roles.reviewer.adapter");
  assert.match(e?.message ?? "", /does not enforce read-only/);
  assert.ok(bad.guarantees, "the table is reported on a refused spec too");

  const acc = validateSpecDocument(doc({ "local-subagent": {} }, { readOnly: "none" }), { baseDir: repoRoot });
  assert.deepEqual(acc.issues.filter((i) => i.severity === "error").map((i) => i.path), ["roles.reviewer.accept.readOnly"]);
  const unknown = validateSpecDocument(doc({ "local-subagent": {} }, { readOnly: "maybe", cancel: "sweep" }), { baseDir: repoRoot });
  assert.deepEqual(unknown.issues.filter((i) => i.severity === "error").map((i) => i.path).sort(), ["roles.reviewer.accept.cancel", "roles.reviewer.accept.readOnly"]);
});

test("declarations: local-subagent and sandbox state what they do", () => {
  assert.deepEqual(localSubagentGuarantees(), { readOnly: "harness", budgetUsd: "harness", maxTurns: "harness", deadline: "harness", cancel: true, workspaceConfinement: "sweep" });
  assert.equal(localSubagentGuarantees({ confine: false }).workspaceConfinement, "none");
  assert.equal(localSubagentGuarantees({ readOnlyTools: ["Read", "Edit(//tmp/x/**)"] }).readOnly, "none", "a scoped write could be the workspace");
  assert.equal(declaredGuarantees("sandbox")?.workspaceConfinement, "harness");
  assert.equal(declaredGuarantees("nope"), null);
});

test("validate's table: one line per role, dependencies starred, the controller's deadline named", () => {
  const v = validateSpecDocument(
    {
      specVersion: "0.2", engagement: { name: "t" }, work: { provider: "em", config: {} },
      roles: { implementer: { adapter: "local-subagent" }, other: { adapter: "cloud-thing" } },
      pipeline: { entry: "i", guards: { maxRounds: 1, maxHops: 3 }, steps: [{ id: "i", kind: "agent", role: "implementer", contract: "roles/implementer.md", produces: ["report"], on: { done: "node-done" } }] },
    },
    { baseDir: repoRoot },
  );
  const text = formatRoleGuarantees(v.guarantees!);
  assert.match(text, /implementer → local-subagent: readOnly harness, budgetUsd harness, maxTurns harness, deadline harness, cancel yes, confinement sweep/);
  assert.match(text, /other → cloud-thing: guarantees unknown until the adapter is built/);
  const weak = formatRoleGuarantees({ reviewer: { adapter: "weak", effective: { ...WEAK }, needs: ["readOnly", "deadline"], accept: { readOnly: "sweep" }, controllerDeadline: true } });
  assert.match(weak, /readOnly\* sweep \[accepted: sweep\].*deadline\* sweep \(controller\).*cancel no/);
});

test("loader: a t3 reviewer warns on read-only by sweep, errors on an unaccepted budget, and is clean once both are accepted", () => {
  const doc = (accept?: Record<string, string>) => ({
    specVersion: "0.2",
    engagement: { name: "t" },
    work: { provider: "em", config: {} },
    adapters: { t3: {} },
    policy: { budgets: { perTask: { usd: 2, wallClock: "20m" } } },
    roles: { reviewer: { adapter: "t3", model: "codex/gpt-6.1-sol", ...(accept ? { accept } : {}) } },
    pipeline: {
      entry: "review",
      guards: { maxRounds: 2, maxHops: 10 },
      steps: [{ id: "review", kind: "agent", role: "reviewer", contract: "roles/reviewer.md", produces: ["findings"], readOnly: true, on: { done: "node-done" } }],
    },
  });
  const bare = validateSpecDocument(doc(), { baseDir: repoRoot });
  assert.equal(bare.ok, false);
  assert.deepEqual(bare.issues.map((i) => `${i.severity}:${i.message.match(/needs (\w+)/)?.[1]}`).sort(), ["error:budgetUsd", "warning:deadline", "warning:readOnly"]);
  const accepted = validateSpecDocument(doc({ readOnly: "sweep", budgetUsd: "none", deadline: "sweep" }), { baseDir: repoRoot });
  assert.ok(accepted.ok, JSON.stringify(accepted.issues));
  assert.deepEqual(accepted.issues, []);
  assert.match(formatRoleGuarantees(accepted.guarantees!), /reviewer → t3: readOnly\* sweep \[accepted: sweep\], budgetUsd\* none \[accepted: none\], maxTurns none, deadline\* sweep \(controller\) \[accepted: sweep\], cancel no, confinement sweep/);
});

test("loader: t3 with another adapter on one pipeline is refused, at each role that is not on t3", () => {
  const doc = (roles: Record<string, unknown>) => ({
    specVersion: "0.2",
    engagement: { name: "t" },
    work: { provider: "em", config: {} },
    adapters: { t3: {}, "local-subagent": {}, sandbox: {} },
    roles,
    pipeline: {
      entry: "implement",
      guards: { maxRounds: 2, maxHops: 10 },
      steps: [
        { id: "implement", kind: "agent", role: "implementer", contract: "roles/implementer.md", produces: ["report"], on: { done: "review", failed: "implement" } },
        { id: "review", kind: "agent", role: "reviewer", contract: "roles/reviewer.md", produces: ["findings"], readOnly: true, on: { done: "node-done", failed: "implement" } },
      ],
    },
  });
  const t3 = { adapter: "t3", model: "sonnet" };
  const t3Reviewer = { ...t3, accept: { readOnly: "sweep" } };
  const mixing = (v: { issues: Array<{ severity: string; path: string; message: string; fix: string }> }) => v.issues.filter((i) => / on t3: /.test(i.message));

  // The obvious thing to try: a t3 implementer, reviewed by local-subagent, whose read-only is the harness's.
  const mixed = validateSpecDocument(doc({ implementer: t3, reviewer: { adapter: "local-subagent", model: "opus" } }), { baseDir: repoRoot });
  assert.equal(mixed.ok, false);
  assert.deepEqual(mixing(mixed).map((i) => [i.severity, i.path]), [["error", "roles.reviewer.adapter"]]);
  assert.match(mixing(mixed)[0]!.message, /^role reviewer runs on local-subagent in a pipeline whose implementer runs on t3: t3 keeps a node in its own T3 worktree/);
  assert.equal(mixing(mixed)[0]!.fix, "Bind every role the pipeline's agent and judge steps use to `t3`, or none of them.");

  // The other way round, and with an adapter this build cannot describe.
  const reversed = validateSpecDocument(doc({ implementer: { adapter: "sandbox", model: "sonnet" }, reviewer: t3Reviewer }), { baseDir: repoRoot });
  assert.deepEqual(mixing(reversed).map((i) => i.path), ["roles.implementer.adapter"]);

  // All on t3, or none on it: nothing to say. A role bound but used by no agent or judge step does not count.
  const all = validateSpecDocument(doc({ implementer: t3, reviewer: t3Reviewer, spare: { adapter: "local-subagent", model: "opus" } }), { baseDir: repoRoot });
  assert.ok(all.ok, JSON.stringify(all.issues));
  assert.deepEqual(mixing(all), []);
  const none = validateSpecDocument(doc({ implementer: { adapter: "local-subagent", model: "sonnet" }, reviewer: { adapter: "sandbox", model: "opus" } }), { baseDir: repoRoot });
  assert.ok(none.ok, JSON.stringify(none.issues));
});
