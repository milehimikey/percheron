/**
 * Spec loader: the canonical example loads and maps; every strictness rule
 * refuses with the exact field path; the Controller accepts what the loader
 * produces.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Controller } from "./controller.js";
import {
  parseDuration,
  splitArgv,
  validateSpecDocument,
  validateSpecFile,
  validateSpecText,
  loadSpecFile,
  SpecValidationError,
} from "./spec-loader.js";
import type { SpecIssue } from "./spec-loader.js";
import type { Provider } from "../contracts/provider.js";
import type { Ledger } from "../contracts/ledger.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const EXAMPLE = join(repoRoot, "examples", "em-engagement.yaml");

type Issues = SpecIssue[] | { issues: SpecIssue[] };
const errors = (v: Issues) => (Array.isArray(v) ? v : v.issues).filter((i) => i.severity === "error");
const paths = (v: Issues) => errors(v).map((i) => i.path);

/** A minimal valid document to mutate in the negative tests. */
function base(): Record<string, unknown> {
  return {
    specVersion: "0.2",
    engagement: { name: "t" },
    work: { provider: "em", config: { model: "m.em", engagement: "t" } },
    roles: {
      implementer: { adapter: "local-subagent", model: "sonnet" },
      critic: { adapter: "local-subagent", model: "opus", independence: { modelNot: ["implementer"] } },
    },
    pipeline: {
      entry: "implement",
      guards: { maxRounds: 2, maxHops: 10 },
      steps: [
        {
          id: "implement", kind: "agent", role: "implementer", contract: "roles/implementer.md",
          produces: ["pr"], on: { done: "validate", failed: "implement", blocked: "escalate" },
        },
        { id: "validate", kind: "check", run: ["true"], on: { done: "gate", failed: "implement" } },
        {
          id: "gate", kind: "human", gate: { summary: "merge?" },
          acceptance: { observer: "git-merged", candidateRef: "branch", verdicts: ["merged"] },
          on: { done: "node-done" },
        },
      ],
    },
  };
}

function check(mutate: (d: Record<string, unknown>) => void) {
  const d = base();
  mutate(d);
  return validateSpecDocument(d, { baseDir: repoRoot });
}

test("the canonical example validates with no errors and maps onto EngagementSpec", async () => {
  const v = await validateSpecFile(EXAMPLE);
  assert.deepEqual(errors(v.issues), [], JSON.stringify(v.issues, null, 1));
  assert.ok(v.ok && v.spec);
  const s = v.spec;
  assert.equal(s.name, "checkout-2026-11");
  assert.equal(s.specVersion, "0.2");
  assert.equal(s.engagement?.mode, "build");
  assert.equal(s.engagement?.goalSpec, join(repoRoot, "examples", "goal-spec.md"));
  assert.deepEqual(s.work.transitions, {
    onDispatch: "building", onGateParked: "awaiting-merge", onGateCleared: "merged", onEscalate: "held", onReopen: "planned",
  });
  assert.deepEqual(s.budgets, {
    perNodeUsd: 15, dispatchFloorUsd: 0.5, perTask: { usd: 6, maxTurns: 80, timeoutMs: 20 * 60_000 },
  });
  assert.deepEqual(s.scheduling, { maxConcurrent: 4 });
  assert.deepEqual(s.policy, { ratifiers: ["mikey"], mergeAuthority: "human", exceptionRouting: "human_only" });
  assert.deepEqual(s.roles["critic"]?.independence, { freshContext: true, modelNot: ["implementer"], blindTo: ["review"] });
  assert.ok(s.tools && "em" in s.tools);
  assert.deepEqual(s.adapters, { "local-subagent": {} });

  const impl = s.pipeline.steps[0];
  assert.ok(impl?.kind === "agent");
  assert.equal(impl.contractRef, join(repoRoot, "roles", "implementer.md"));
  assert.deepEqual(impl.produces, ["pr", "evidenceMap", "continuationNote"]);

  const validate = s.pipeline.steps[1];
  assert.ok(validate?.kind === "check");
  assert.deepEqual(validate.run, [
    ["em", "validate", "models/checkout.em", "--slice-ready", "{key}", "--json"],
    ["./gradlew", "test", "--quiet"],
  ]);

  const review = s.pipeline.steps.find((x) => x.id === "review");
  assert.ok(review?.kind === "agent" && review.readOnly === true && review.parallelWith?.[0] === "critique");

  const gate = s.pipeline.steps.at(-1);
  assert.ok(gate?.kind === "human");
  assert.deepEqual(gate.acceptance, { observer: "git-merged", candidateRef: "branch", verdicts: ["merged"] });
  assert.deepEqual(gate.on, { done: "node-done", failed: "escalate" });
});

test("the Controller accepts the loaded example (constructor validation parity)", async () => {
  const { spec, warnings } = await loadSpecFile(EXAMPLE);
  assert.deepEqual(warnings, []);
  const provider = {
    info: () => ({ id: "em", version: "0", requires: [] }),
    parseConfig: (raw: unknown) => raw,
    preflight: async () => [],
    deriveGraph: async () => ({ nodes: [], derivedFrom: { id: "x", version: "0" } }),
    readiness: async () => ({ ready: true, blockedBy: [] }),
    nodeContext: async () => ({ key: "k", briefRefs: [], facts: {} }),
    onTransition: async () => {},
  } satisfies Provider<unknown>;
  const ok = { ok: true as const, position: "0" };
  const ledger = { load: async () => ({ nodes: [], events: [], position: "0" }), setNodeState: async () => ok, append: async () => ok } satisfies Ledger;
  assert.doesNotThrow(() => new Controller(spec, { provider, adapters: {}, observers: {}, ledger, log: () => {} }));
});

test("the minimal base is valid", () => {
  const v = check(() => {});
  assert.deepEqual(errors(v.issues), []);
  assert.ok(v.ok);
});

test("unknown keys are refused with their path — anywhere", () => {
  assert.deepEqual(paths(check((d) => { d["prose"] = "never"; })), ["prose"]);
  assert.deepEqual(paths(check((d) => { (d["work"] as Record<string, unknown>)["notes"] = 1; })), ["work.notes"]);
  const v = check((d) => { ((d["pipeline"] as Record<string, unknown>)["steps"] as Record<string, unknown>[])[0]!["prompt"] = "be careful"; });
  assert.deepEqual(paths(v.issues), ["pipeline.steps[0].prompt"]);
});

test("specVersion: must be a quoted string with a supported major", () => {
  const num = check((d) => { d["specVersion"] = 0.2; });
  assert.deepEqual(paths(num.issues), ["specVersion"]);
  assert.match(errors(num.issues)[0]?.fix ?? "", /quoted/);
  const major = check((d) => { d["specVersion"] = "1.0"; });
  assert.match(errors(major.issues)[0]?.message ?? "", /major 1 is not supported/);
});

test("closed enums: exits, produces, step kinds, exit names in `on`", () => {
  assert.deepEqual(paths(check((d) => { (d["pipeline"] as Record<string, unknown>)["exits"] = ["done", "failed"]; })), ["pipeline.exits"]);
  const steps = (d: Record<string, unknown>) => (d["pipeline"] as Record<string, unknown>)["steps"] as Record<string, unknown>[];
  assert.deepEqual(paths(check((d) => { steps(d)[0]!["produces"] = ["pr", "poem"]; })), ["pipeline.steps[0].produces"]);
  assert.deepEqual(paths(check((d) => { steps(d)[1]!["kind"] = "llm"; })), ["pipeline.steps[1].kind"]);
  assert.deepEqual(paths(check((d) => { (steps(d)[0]!["on"] as Record<string, string>)["maybe"] = "validate"; })), ["pipeline.steps[0].on.maybe"]);
});

test("routes must resolve; node-done and escalate are keywords, never step ids", () => {
  const steps = (d: Record<string, unknown>) => (d["pipeline"] as Record<string, unknown>)["steps"] as Record<string, unknown>[];
  assert.deepEqual(paths(check((d) => { (steps(d)[0]!["on"] as Record<string, string>)["done"] = "nowhere"; })), ["pipeline.steps[0].on.done"]);
  const v = check((d) => { steps(d).push({ id: "escalate", kind: "human", gate: { summary: "x" }, acceptance: { observer: "o", candidateRef: "pr", verdicts: ["ok"] } }); });
  assert.deepEqual(paths(v.issues), ["pipeline.steps[3].id"]);
  assert.match(errors(v.issues)[0]?.fix ?? "", /built in/);
  assert.deepEqual(paths(check((d) => { (d["pipeline"] as Record<string, unknown>)["entry"] = "ghost"; })), ["pipeline.entry"]);
});

test("parallel groups: symmetric membership and identical routes", () => {
  const v = check((d) => {
    const steps = (d["pipeline"] as Record<string, unknown>)["steps"] as Record<string, unknown>[];
    steps.splice(2, 0,
      { id: "review", kind: "agent", role: "implementer", contract: "roles/reviewer.md", produces: ["findings"], parallelWith: ["critique"], on: { done: "gate", failed: "implement" } },
      { id: "critique", kind: "agent", role: "critic", contract: "roles/critic.md", produces: ["findings"], on: { done: "gate" } },
    );
    (steps[1]!["on"] as Record<string, string>)["done"] = "review";
  });
  const p = paths(v.issues);
  assert.ok(p.includes("pipeline.steps[2].parallelWith"), p.join());
  assert.ok(p.includes("pipeline.steps[2].on"), p.join());
});

test("independence.modelNot is checked statically", () => {
  const v = check((d) => { ((d["roles"] as Record<string, Record<string, unknown>>)["critic"] as Record<string, unknown>)["model"] = "sonnet"; });
  assert.deepEqual(paths(v.issues), ["roles.critic.model"]);
  assert.match(errors(v.issues)[0]?.message ?? "", /independence violated/);
  const unknownRole = check((d) => { (((d["roles"] as Record<string, Record<string, unknown>>)["critic"] as Record<string, unknown>)["independence"] as Record<string, unknown>)["modelNot"] = ["ghost"]; });
  assert.deepEqual(paths(unknownRole.issues), ["roles.critic.independence.modelNot"]);
});

test("check.run placeholders: {node.key} → {key}, {config.*} substituted, anything else refused", () => {
  const steps = (d: Record<string, unknown>) => (d["pipeline"] as Record<string, unknown>)["steps"] as Record<string, unknown>[];
  const ok = check((d) => { steps(d)[1]!["run"] = ['em validate {config.model} --slice-ready {node.key} --json "quoted arg"']; });
  assert.deepEqual(errors(ok.issues), []);
  const run = (ok.spec?.pipeline.steps[1] as { run: string[][] }).run;
  assert.deepEqual(run, [["em", "validate", "m.em", "--slice-ready", "{key}", "--json", "quoted arg"]]);
  const bad = check((d) => { steps(d)[1]!["run"] = ["em coverage {model} --tests {constitution.testDir}"]; });
  assert.deepEqual(paths(bad.issues), ["pipeline.steps[1].run[0]", "pipeline.steps[1].run[0]"]);
  const missing = check((d) => { steps(d)[1]!["run"] = ["em x {config.nope}"]; });
  assert.match(errors(missing.issues)[0]?.message ?? "", /does not resolve to a scalar/);
  const unbalanced = check((d) => { steps(d)[1]!["run"] = ['echo "oops']; });
  assert.deepEqual(paths(unbalanced.issues), ["pipeline.steps[1].run[0]"]);
});

test("policy: only implemented authority values; totals warn but do not block", () => {
  const v = check((d) => { d["policy"] = { mergeAuthority: "controller", exceptionRouting: "orchestrator" }; });
  assert.deepEqual(paths(v.issues), ["policy.mergeAuthority", "policy.exceptionRouting"]);
  const t = check((d) => { d["policy"] = { budgets: { total: { usd: 600 }, perNode: { usd: 15 } } }; });
  assert.ok(t.ok);
  assert.deepEqual(errors(t.issues), []);
  assert.equal(t.issues[0]?.severity, "warning");
  assert.equal(t.issues[0]?.path, "policy.budgets.total");
  assert.equal(t.spec?.budgets?.perNodeUsd, 15);
});

test("scheduling accepts only the implemented semantics", () => {
  const v = check((d) => { d["scheduling"] = { dispatchWhen: "levelComplete", levels: "barrier", maxConcurrent: 0 }; });
  assert.deepEqual(paths(v.issues), ["scheduling.dispatchWhen", "scheduling.levels", "scheduling.maxConcurrent"]);
});

test("human gates need an observer and a harvested candidate ref; {pr.url} maps to pr", () => {
  const steps = (d: Record<string, unknown>) => (d["pipeline"] as Record<string, unknown>)["steps"] as Record<string, unknown>[];
  const noObs = check((d) => { steps(d)[2]!["acceptance"] = { candidateRef: "pr", verdicts: ["merged"] }; });
  assert.deepEqual(paths(noObs.issues), ["pipeline.steps[2].acceptance.observer"]);
  const docStyle = check((d) => { steps(d)[2]!["acceptance"] = { observer: "gh-merged", candidate: "{pr.url}", verdicts: ["merged"] }; });
  assert.deepEqual(errors(docStyle.issues), []);
  assert.equal((docStyle.spec?.pipeline.steps[2] as { acceptance: { candidateRef: string } }).acceptance.candidateRef, "pr");
});

test("judge steps are advisory only, run under a bound role, and resolve rubric ids to files", () => {
  const withJudge = (d: Record<string, unknown>, step: Record<string, unknown>) => {
    const steps = (d["pipeline"] as Record<string, unknown>)["steps"] as Record<string, unknown>[];
    steps.splice(2, 0, step);
    (steps[1]!["on"] as Record<string, string>)["done"] = "judge";
  };
  const v = check((d) => {
    (d["roles"] as Record<string, unknown>)["judge"] = { adapter: "local-subagent", model: "haiku" };
    withJudge(d, { id: "judge", kind: "judge", rubrics: ["slice-doc-quality"], advisory: false, on: { done: "gate" } });
  });
  assert.deepEqual(paths(v.issues), ["pipeline.steps[2].advisory"]);

  // The shipped rubric and contract resolve to real files; a default role of `judge` applies.
  const ok = check((d) => {
    (d["roles"] as Record<string, unknown>)["judge"] = { adapter: "local-subagent", model: "haiku" };
    withJudge(d, { id: "judge", kind: "judge", rubrics: ["slice-doc-quality"], on: { done: "gate" } });
  });
  assert.deepEqual(errors(ok.issues), []);
  const judge = ok.spec?.pipeline.steps[2];
  assert.ok(judge && judge.kind === "judge");
  assert.equal(judge.role, "judge");
  assert.match(judge.contractRef, /roles\/judge\.md$/);
  assert.match(judge.rubricRefs[0] ?? "", /rubrics\/slice-doc-quality\.md$/);

  // No bound role: an error naming the fix. An unknown rubric id: a warning, not an error.
  const noRole = check((d) => { withJudge(d, { id: "judge", kind: "judge", rubrics: ["nope"], on: { done: "gate" } }); });
  assert.deepEqual(paths(errors(noRole.issues)), ["pipeline.steps[2].role"]);
  assert.ok(noRole.issues.some((i) => i.severity === "warning" && i.path === "pipeline.steps[2].rubrics"));
});

test("roles must be declared under adapters when an adapters block exists", () => {
  const v = check((d) => { d["adapters"] = { "claude-cloud": {} }; });
  assert.deepEqual(paths(v.issues), ["roles.implementer.adapter", "roles.critic.adapter"]);
});

test("a missing contract file is a warning, not an error", () => {
  const v = check((d) => {
    (((d["pipeline"] as Record<string, unknown>)["steps"] as Record<string, unknown>[])[0] as Record<string, unknown>)["contract"] = "roles/nope.md";
  });
  assert.ok(v.ok);
  assert.equal(v.issues[0]?.severity, "warning");
  assert.equal(v.issues[0]?.path, "pipeline.steps[0].contract");
});

test("YAML syntax errors come back as one issue, nothing validated", () => {
  const v = validateSpecText("pipeline: [unclosed", { baseDir: repoRoot });
  assert.equal(v.ok, false);
  assert.equal(v.issues.length, 1);
  assert.match(v.issues[0]?.message ?? "", /YAML parse error/);
});

test("loadSpecFile throws a SpecValidationError that lists every issue", async () => {
  await assert.rejects(loadSpecFile(join(repoRoot, "examples", "does-not-exist.yaml")), (e: unknown) => {
    assert.ok(e instanceof SpecValidationError);
    assert.equal(e.issues.length, 1);
    return true;
  });
});

test("helpers: durations and argv splitting", () => {
  assert.equal(parseDuration("2h"), 7_200_000);
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration("250ms"), 250);
  assert.equal(parseDuration(1500), 1500);
  assert.equal(parseDuration("soon"), null);
  assert.deepEqual(splitArgv(`a "b c" d\\ e 'f"g'`), ["a", "b c", "d e", 'f"g']);
  assert.equal(splitArgv(`a "b`), null);
  assert.deepEqual(splitArgv("   "), []);
});

test("findings.classes: a list of slugs loads; anything else is refused at its path", () => {
  const ok = validateSpecDocument({ ...base(), findings: { classes: ["spec-fidelity", "test-honesty"] } }, { baseDir: repoRoot });
  assert.deepEqual(errors(ok), []);
  assert.deepEqual(ok.spec?.findings, { classes: ["spec-fidelity", "test-honesty"] });
  assert.deepEqual(paths(validateSpecDocument({ ...base(), findings: { classes: [] } }, { baseDir: repoRoot })), ["findings.classes"]);
  assert.deepEqual(paths(validateSpecDocument({ ...base(), findings: { classes: ["Has Spaces"] } }, { baseDir: repoRoot })), ["findings.classes"]);
  assert.deepEqual(paths(validateSpecDocument({ ...base(), findings: {} }, { baseDir: repoRoot })), ["findings.classes"]);
  assert.deepEqual(paths(validateSpecDocument({ ...base(), findings: { classes: ["spec-fidelity"], severities: [] } }, { baseDir: repoRoot })), ["findings.severities"]);
});

test("decisions.classes: a list of slugs loads; anything else is refused at its path", () => {
  const ok = validateSpecDocument({ ...base(), decisions: { classes: ["naming", "field-shape"] } }, { baseDir: repoRoot });
  assert.deepEqual(errors(ok), []);
  assert.deepEqual(ok.spec?.decisions, { classes: ["naming", "field-shape"] });
  assert.deepEqual(paths(validateSpecDocument({ ...base(), decisions: { classes: ["Has Spaces"] } }, { baseDir: repoRoot })), ["decisions.classes"]);
  assert.deepEqual(paths(validateSpecDocument({ ...base(), decisions: { autonomy: [] } }, { baseDir: repoRoot })), ["decisions.autonomy"]);
  assert.equal(validateSpecDocument({ ...base(), decisions: { handover: "upstream" } }, { baseDir: repoRoot }).spec?.decisions?.handover, "upstream");
  assert.deepEqual(paths(validateSpecDocument({ ...base(), decisions: { handover: "everything" } }, { baseDir: repoRoot })), ["decisions.handover"]);
  const produces = base();
  ((produces["pipeline"] as { steps: Array<Record<string, unknown>> }).steps[0] as Record<string, unknown>)["produces"] = ["pr", "decision", "brief"];
  assert.deepEqual(errors(validateSpecDocument(produces, { baseDir: repoRoot })), []);
});

test("upstream: an earlier engagement's spec path is resolved, with defaults; a bad entry is refused at its path", () => {
  const ok = validateSpecDocument({ ...base(), upstream: [{ spec: "model.yaml" }, { spec: "/abs/shape.yaml", decisions: "all", wait: "ruled" }] }, { baseDir: repoRoot });
  assert.deepEqual(errors(ok), []);
  assert.deepEqual(ok.spec?.upstream, [
    { spec: join(repoRoot, "model.yaml"), decisions: "same-node", wait: "settled" },
    { spec: "/abs/shape.yaml", decisions: "all", wait: "ruled" },
  ]);
  assert.deepEqual(paths(validateSpecDocument({ ...base(), upstream: [] }, { baseDir: repoRoot })), ["upstream"]);
  assert.deepEqual(paths(validateSpecDocument({ ...base(), upstream: [{ decisions: "all" }] }, { baseDir: repoRoot })), ["upstream[0].spec"]);
  assert.deepEqual(paths(validateSpecDocument({ ...base(), upstream: [{ spec: "m.yaml", decisions: "some" }] }, { baseDir: repoRoot })), ["upstream[0].decisions"]);
  assert.deepEqual(paths(validateSpecDocument({ ...base(), upstream: [{ spec: "m.yaml", wait: "merged" }] }, { baseDir: repoRoot })), ["upstream[0].wait"]);
});

test("a sign-off gate needs no candidate or verdicts, and {node.signedBy} is a runtime placeholder", () => {
  const doc = base() as { pipeline: { steps: Array<Record<string, unknown>> } };
  doc.pipeline.steps.push(
    { id: "sign", kind: "human", gate: { summary: "ratify" }, acceptance: { observer: "sign-off" }, on: { done: "ratify" } },
    { id: "ratify", kind: "check", run: [["em", "slice", "ratify", "{node.key}", "--by", "{node.signedBy}", "{node.base}"]], on: { done: "node-done", failed: "escalate" } },
  );
  const v = validateSpecDocument(doc, { baseDir: repoRoot });
  assert.deepEqual(errors(v), []);
  const steps = v.spec!.pipeline.steps;
  const sign = steps.find((x) => x.id === "sign");
  assert.deepEqual(sign?.kind === "human" && sign.acceptance, { observer: "sign-off", candidateRef: "", verdicts: ["signed"] });
  const ratify = steps.find((x) => x.id === "ratify");
  assert.deepEqual(ratify?.kind === "check" && ratify.run, [["em", "slice", "ratify", "{key}", "--by", "{signedBy}", "{base}"]]);
});

test("an irreversible step is entered only from a gate that waits for an observed fact, escalates on failure and is never retried", () => {
  const make = (gate: Record<string, unknown>, apply: Record<string, unknown> = {}) => {
    const doc = base() as { pipeline: { entry: string; steps: Array<Record<string, unknown>> } };
    const first = doc.pipeline.steps[0]!;
    doc.pipeline.steps = [
      { ...first, on: { ...(first["on"] as object), done: "gate" } },
      { id: "gate", kind: "human", gate: { summary: "approve the plan" }, ...gate, on: { done: "apply", failed: "escalate" } },
      { id: "apply", kind: "check", irreversible: true, run: [["sh", "apply.sh", "{node.key}"]], on: { done: "node-done", failed: "escalate" }, ...apply },
    ];
    return validateSpecDocument(doc, { baseDir: repoRoot });
  };
  const merged = { acceptance: { observer: "git-merged", candidateRef: "branch", verdicts: ["merged"] } };
  assert.deepEqual(errors(make(merged)), []);
  assert.deepEqual(paths(make({ acceptance: { observer: "decisions-ruled" } })), ["pipeline.steps[2].irreversible"]);
  assert.deepEqual(paths(make(merged, { on: { done: "node-done", failed: "gate" } })), ["pipeline.steps[2].on.failed"]);
  assert.deepEqual(paths(make(merged, { retryUnrelated: 1 })), ["pipeline.steps[2].retryUnrelated"]);
});

test("escalateOn is a non-empty list of exit codes", () => {
  const make = (escalateOn: unknown) => {
    const doc = base() as { pipeline: { entry: string; steps: Array<Record<string, unknown>> } };
    const first = doc.pipeline.steps[0]!;
    doc.pipeline.steps = [
      { ...first, on: { ...(first["on"] as object), done: "plan" } },
      { id: "plan", kind: "check", run: [["sh", "plan.sh"]], escalateOn, on: { done: "node-done", failed: "escalate" } },
    ];
    return validateSpecDocument(doc, { baseDir: repoRoot });
  };
  const ok = make([78]);
  assert.deepEqual(errors(ok), []);
  const plan = ok.spec?.pipeline.steps[1];
  assert.deepEqual(plan?.kind === "check" && plan.escalateOn, [78]);
  for (const bad of [[], [0], [256], ["78"], 78]) assert.deepEqual(paths(make(bad)), ["pipeline.steps[1].escalateOn"]);
});

test("ledger.remote takes an http URL and nothing else", () => {
  assert.deepEqual(validateSpecDocument({ ...base(), ledger: { remote: "http://localhost:8090" } }, { baseDir: repoRoot }).spec?.ledger, { remote: "http://localhost:8090" });
  assert.deepEqual(paths(validateSpecDocument({ ...base(), ledger: { remote: "localhost:8090" } }, { baseDir: repoRoot })), ["ledger.remote"]);
  assert.deepEqual(paths(validateSpecDocument({ ...base(), ledger: { file: "x.json" } }, { baseDir: repoRoot })), ["ledger.file", "ledger.remote"]);
});

test("{config.*} that names a file beside the spec is written as a check finds it, from the workspace root (#53)", async () => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  // The spec in one directory of a repository, the model in another.
  const root = await mkdtemp(join(tmpdir(), "percheron-paths-"));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "percheron"));
  await mkdir(join(root, "model", "feature"), { recursive: true });
  await writeFile(join(root, "model", "shop.em"), "model \"shop\"\n");
  const load = (config: Record<string, unknown>, run: string[], adapters?: Record<string, unknown>) => {
    const d = base();
    (d["work"] as Record<string, unknown>)["config"] = config;
    ((d["pipeline"] as Record<string, unknown>)["steps"] as Record<string, unknown>[])[1]!["run"] = run;
    if (adapters) d["adapters"] = adapters;
    const v = validateSpecDocument(d, { baseDir: join(root, "percheron") });
    assert.deepEqual(errors(v.issues), []);
    return (v.spec!.pipeline.steps[1] as { run: string[][] }).run[0];
  };
  assert.deepEqual(
    load({ model: "../model/shop.em", engagement: "model", base: "feature/x" }, ["em validate {config.model} {config.engagement} {config.base}"]),
    ["em", "validate", "model/shop.em", "model", "feature/x"],
    "the model's path is read from the repository root; a slug and a branch name are left as written",
  );
  // A file outside the repository a workspace is a checkout of can only be named absolutely.
  const elsewhere = await mkdtemp(join(tmpdir(), "percheron-code-"));
  assert.deepEqual(
    load({ model: "../model/shop.em", engagement: "e" }, ["em validate {config.model}"], { "local-subagent": { repoRoot: elsewhere } }),
    ["em", "validate", join(root, "model", "shop.em")],
  );
  // A path that does not exist yet is not guessed at.
  assert.deepEqual(load({ model: "../model/later.em", engagement: "e" }, ["em validate {config.model}"]), ["em", "validate", "../model/later.em"]);
});

test("onEscalate without onReopen is warned about: a reopened node would stay held (#50)", () => {
  const warned = check((d) => { (d["work"] as Record<string, unknown>)["transitions"] = { onEscalate: "held" }; });
  assert.ok(warned.ok);
  assert.deepEqual(warned.issues.filter((i) => i.severity === "warning").map((i) => i.path), ["work.transitions.onReopen"]);
  const fine = check((d) => { (d["work"] as Record<string, unknown>)["transitions"] = { onEscalate: "held", onReopen: "planned" }; });
  assert.deepEqual(fine.issues, []);
});

test("whenBaseMoves names check steps to run again and a writing step for a conflict (#51)", () => {
  const gate = (d: Record<string, unknown>) => ((d["pipeline"] as Record<string, unknown>)["steps"] as Record<string, unknown>[])[2]!;
  const ok = check((d) => { gate(d)["whenBaseMoves"] = { recheck: "validate", conflicts: "implement" }; });
  assert.deepEqual(errors(ok.issues), []);
  assert.deepEqual((ok.spec!.pipeline.steps[2] as { whenBaseMoves?: unknown }).whenBaseMoves, { recheck: ["validate"], conflicts: "implement" });
  assert.deepEqual(paths(check((d) => { gate(d)["whenBaseMoves"] = { recheck: ["implement"] }; })), ["pipeline.steps[2].whenBaseMoves.recheck"]);
  assert.deepEqual(paths(check((d) => { gate(d)["whenBaseMoves"] = { recheck: ["validate"], conflicts: "validate" }; })), ["pipeline.steps[2].whenBaseMoves.conflicts"]);
  assert.deepEqual(paths(check((d) => { gate(d)["whenBaseMoves"] = { conflicts: "implement" }; })), ["pipeline.steps[2].whenBaseMoves.recheck"]);
  assert.deepEqual(paths(check((d) => { gate(d)["whenBaseMoves"] = { recheck: "validate", sometimes: true }; })), ["pipeline.steps[2].whenBaseMoves.sometimes"]);
});

test("scheduling.holdWhen takes thresholds of two or more (#55)", () => {
  const ok = check((d) => { d["scheduling"] = { holdWhen: { escalatedAtStep: 2, unruledInClass: 3 } }; });
  assert.deepEqual(ok.spec?.scheduling, { holdWhen: { escalatedAtStep: 2, unruledInClass: 3 } });
  assert.deepEqual(paths(check((d) => { d["scheduling"] = { holdWhen: { escalatedAtStep: 1 } }; })), ["scheduling.holdWhen.escalatedAtStep"]);
  assert.deepEqual(paths(check((d) => { d["scheduling"] = { holdWhen: { blocked: 2 } }; })), ["scheduling.holdWhen.blocked"]);
});

test("notify: a webhook is named by the variable that holds its URL, never by the URL", () => {
  const ok = validateSpecDocument({ ...base(), notify: { webhook: { urlEnv: "PERCHERON_NOTIFY_URL", format: "slack" }, on: ["escalated", "escalated"] } }, { baseDir: repoRoot });
  assert.deepEqual(errors(ok), []);
  assert.deepEqual(ok.spec?.notify, { webhook: { urlEnv: "PERCHERON_NOTIFY_URL", format: "slack" }, on: ["escalated"] });
  assert.deepEqual(validateSpecDocument({ ...base(), notify: { webhook: { urlEnv: "HOOK" } } }, { baseDir: repoRoot }).spec?.notify, { webhook: { urlEnv: "HOOK" } });
  assert.equal(validateSpecDocument(base(), { baseDir: repoRoot }).spec?.notify, undefined);

  const bad = (notify: unknown) => paths(validateSpecDocument({ ...base(), notify }, { baseDir: repoRoot }));
  assert.deepEqual(bad({}), ["notify.webhook"]);
  assert.deepEqual(bad({ webhook: { url: "https://hooks.slack.com/services/T/B/x" } }), ["notify.webhook.url", "notify.webhook.urlEnv"]);
  assert.deepEqual(bad({ webhook: { urlEnv: "https://hooks.slack.com/services/T/B/x" } }), ["notify.webhook.urlEnv"]);
  assert.deepEqual(bad({ webhook: { urlEnv: "HOOK", format: "teams" } }), ["notify.webhook.format"]);
  assert.deepEqual(bad({ webhook: { urlEnv: "HOOK" }, on: ["done"] }), ["notify.on"]);
  assert.deepEqual(bad({ webhook: { urlEnv: "HOOK" }, on: [] }), ["notify.on"]);
});

test("failedOn: what the forge can say that refuses a gate, for the pr-merged observer only", () => {
  const gate = (d: Record<string, unknown>) => ((d["pipeline"] as Record<string, unknown>)["steps"] as Record<string, unknown>[])[2]!;
  const withFailedOn = (failedOn: unknown, observer = "pr-merged") => check((d) => { gate(d)["acceptance"] = { observer, candidateRef: "branch", verdicts: ["merged"], failedOn }; });
  const ok = withFailedOn({ checks: ["test", "lint (ubuntu-latest)"], reviews: "changes-requested" });
  assert.deepEqual(errors(ok.issues), []);
  assert.deepEqual((ok.spec!.pipeline.steps[2] as { acceptance: { failedOn?: unknown } }).acceptance.failedOn, { checks: ["test", "lint (ubuntu-latest)"], reviews: "changes-requested" });
  assert.deepEqual((withFailedOn({ checks: "all" }).spec!.pipeline.steps[2] as { acceptance: { failedOn?: unknown } }).acceptance.failedOn, { checks: "all" });
  assert.equal((check(() => {}).spec!.pipeline.steps[2] as { acceptance: { failedOn?: unknown } }).acceptance.failedOn, undefined, "a spec that does not ask is not given it");
  assert.deepEqual(paths(withFailedOn({ checks: ["test"] }, "git-merged")), ["pipeline.steps[2].acceptance.failedOn"]);
  assert.deepEqual(paths(withFailedOn({})), ["pipeline.steps[2].acceptance.failedOn"]);
  assert.deepEqual(paths(withFailedOn({ checks: [] })), ["pipeline.steps[2].acceptance.failedOn.checks"]);
  assert.deepEqual(paths(withFailedOn({ checks: ["test", "test"] })), ["pipeline.steps[2].acceptance.failedOn.checks"]);
  assert.deepEqual(paths(withFailedOn({ checks: "some" })), ["pipeline.steps[2].acceptance.failedOn.checks"]);
  assert.deepEqual(paths(withFailedOn({ reviews: "approved" })), ["pipeline.steps[2].acceptance.failedOn.reviews"]);
  assert.deepEqual(paths(withFailedOn({ checks: "all", comments: true })), ["pipeline.steps[2].acceptance.failedOn.comments"]);
  // Check runs and commit statuses are two lists.
  const f = (v: unknown) => (withFailedOn(v).spec!.pipeline.steps[2] as { acceptance: { failedOn?: unknown } }).acceptance.failedOn;
  assert.deepEqual(f({ statuses: ["ci/jenkins"] }), { statuses: ["ci/jenkins"] }, "statuses alone are enough");
  assert.deepEqual(f({ checks: ["build"], statuses: "all" }), { checks: ["build"], statuses: "all" });
  assert.deepEqual(f({ checks: ["build"], statuses: ["build"] }), { checks: ["build"], statuses: ["build"] }, "one name in both lists is two things");
  assert.deepEqual(paths(withFailedOn({ checks: "all", statuses: [] })), ["pipeline.steps[2].acceptance.failedOn.statuses"]);
  assert.deepEqual(paths(withFailedOn({ statuses: ["ci", "ci"] })), ["pipeline.steps[2].acceptance.failedOn.statuses"]);
  assert.deepEqual(paths(withFailedOn({ statuses: "some" })), ["pipeline.steps[2].acceptance.failedOn.statuses"]);
  // A status context is compared without regard to case, so two that differ only in case are one name twice. A check run's name is exact.
  assert.deepEqual(paths(withFailedOn({ statuses: ["ci/jenkins", "CI/Jenkins"] })), ["pipeline.steps[2].acceptance.failedOn.statuses"]);
  assert.match(errors(withFailedOn({ statuses: ["ci/jenkins", "lint", "CI/Jenkins"] }))[0]?.message ?? "", /"CI\/Jenkins" differs from another context in the list only in case/);
  assert.deepEqual(f({ checks: ["build", "Build"] }), { checks: ["build", "Build"] });
  assert.deepEqual(f({ statuses: ["CI/Jenkins"] }), { statuses: ["CI/Jenkins"] }, "the spec's own spelling is kept");
  // A `failedOn` that would count nothing is refused, and told why.
  const said = (v: unknown) => withFailedOn(v).issues.filter((i) => i.severity === "error").map((i) => `${i.message} ${i.fix ?? ""}`).join("\n");
  assert.match(said({}), /refused by nothing/);
  assert.match(said({ checks: [] }), /an empty list counts no check run/);
  assert.match(said({ statuses: [] }), /an empty list counts no commit status/);
  assert.match(said({ checks: ["all"] }), /names a check run called "all"[\s\S]*`checks: all` with no brackets/);
  assert.match(said({ statuses: ["all", "ci"] }), /names a commit status called "all"/);
  assert.match(said({ checks: [7] }), /A commit status is never counted here: name it under `statuses`/);
});
