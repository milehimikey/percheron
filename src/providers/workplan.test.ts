/** The work-plan provider: a graph from a plain file, state in a sidecar. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseWorkplan, WorkplanProvider } from "./workplan.js";

const PLAN = `
workplanVersion: "0.1"
defaults:
  base: main
  branchPrefix: shape/
  briefs: [constitution.md]
nodes:
  - key: network
    title: Network and firewall
    briefs: [stacks/network/README.md]
  - key: database
    dependsOn: [network]
    facts: { stateful: "true" }
    branch: infra/db
  - key: dns
    dependsOn: [database]
    hold: waiting on the domain transfer
`;

async function provider() {
  const file = join(await mkdtemp(join(tmpdir(), "percheron-workplan-")), "workplan.yaml");
  await writeFile(file, PLAN);
  const p = new WorkplanProvider();
  return { p, config: p.parseConfig({ file }), file };
}

test("the graph, levels, branches and holds come from the file", async () => {
  const { p, config } = await provider();
  assert.deepEqual(await p.preflight(config), []);
  const g = await p.deriveGraph(config);
  assert.deepEqual(
    g.nodes.map((n) => [n.key, n.dependsOn, n.orderingHint, n.meta]),
    [
      ["network", [], 0, { branch: "shape/network", base: "main" }],
      ["database", ["network"], 1, { branch: "infra/db", base: "main" }],
      ["dns", ["database"], 2, { branch: "shape/dns", base: "main", held: "waiting on the domain transfer" }],
    ],
  );
  assert.deepEqual(await p.readiness(config, "network"), { ready: true, blockedBy: [] });
  assert.deepEqual(await p.readiness(config, "dns"), { ready: false, blockedBy: ["held"] });
  const ctx = await p.nodeContext(config, g.nodes[1]!);
  assert.deepEqual(ctx.briefRefs, ["constitution.md"]);
  assert.deepEqual(ctx.facts, { stateful: "true", branch: "infra/db", base: "main" });
  assert.deepEqual((await p.nodeContext(config, g.nodes[0]!)).briefRefs, ["constitution.md", "stacks/network/README.md"]);
});

test("a node's group is carried onto the graph, and only where the plan names one", async () => {
  const { plan, problems } = parseWorkplan({
    workplanVersion: "0.1",
    nodes: [{ key: "network", group: "Foundations" }, { key: "dns", dependsOn: ["network"] }],
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(plan!.nodes.map((n) => n.group), ["Foundations", undefined]);
  assert.deepEqual(parseWorkplan({ workplanVersion: "0.1", nodes: [{ key: "network", group: 3 }] }).problems, ["nodes[0].group must be a string"]);
});

test("a transition is written beside the plan and comes back as the node's state", async () => {
  const { p, config, file } = await provider();
  await p.onTransition(config, "network", { to: "merged", refs: { branch: "shape/network" }, cause: "gate cleared" });
  const g = await p.deriveGraph(config);
  assert.equal(g.nodes[0]!.meta["state"], "merged");
  assert.equal(g.nodes[1]!.meta["state"], undefined);
  assert.equal(JSON.parse(await readFile(`${file}.state.json`, "utf8")).nodes.network.refs.branch, "shape/network");
});

test("a broken plan is refused at preflight, every problem named", async () => {
  const bad = parseWorkplan({
    workplanVersion: "0.1",
    nodes: [
      { key: "a", dependsOn: ["b"] },
      { key: "b", dependsOn: ["a"], colour: "red" },
      { key: "c", dependsOn: ["missing"] },
      { key: "a" },
    ],
  });
  assert.equal(bad.plan, undefined);
  for (const expected of [/nodes\[1\]\.colour: unknown key/, /"a" is listed twice/, /depends on "missing"/, /dependency cycle: a -> b -> a/]) {
    assert.ok(bad.problems.some((p) => expected.test(p)), `${expected} in ${JSON.stringify(bad.problems)}`);
  }
  assert.match(parseWorkplan({ workplanVersion: 1, nodes: [{ key: "a" }] }).problems[0]!, /workplanVersion/);
  const p = new WorkplanProvider();
  const issues = await p.preflight(p.parseConfig({ file: "/nonexistent/plan.yaml" }));
  assert.deepEqual(issues.map((i) => [i.code, i.blocking]), [["invalid-plan", true]]);
  assert.throws(() => p.parseConfig({ file: "x", extra: 1 }), /unknown key "extra"/);
});
