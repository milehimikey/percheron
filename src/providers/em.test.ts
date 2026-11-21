/**
 * em provider: config parsing and the branch-prefix override (pure parts —
 * everything else shells out to the em CLI).
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { EmProvider, resolveBranch, sliceSpecs } from "./em.js";

test("parseConfig: branchPrefix is optional and must be a branch-name fragment", () => {
  const p = new EmProvider();
  assert.deepEqual(p.parseConfig({ model: "m.em", engagement: "e" }), { model: "m.em", engagement: "e" });
  assert.equal(p.parseConfig({ model: "m.em", engagement: "e", branchPrefix: "percheron/" }).branchPrefix, "percheron/");
  assert.throws(() => p.parseConfig({ model: "m.em", engagement: "e", branchPrefix: "bad prefix" }), /branchPrefix/);
  assert.throws(() => p.parseConfig({ model: "m.em", engagement: "e", branchPrefix: 7 }), /branchPrefix/);
});

test("resolveBranch: em's plan branch unless the prefix overrides it (finding 10: two harnesses, one model)", () => {
  const slice = { key: "fulfill-hold", branch: "impl/fulfill-hold" };
  assert.equal(resolveBranch({}, slice), "impl/fulfill-hold");
  assert.equal(resolveBranch({ branchPrefix: "percheron/" }, slice), "percheron/fulfill-hold");
  assert.equal(resolveBranch({ branchPrefix: "p-" }, slice), "p-fulfill-hold");
});

test("sliceSpecs: a slice's document is `<model>/<slice>` at the hash of its content, and nothing when there is none", async () => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "em-specs-"));
  await mkdir(join(dir, "slices"));
  await writeFile(join(dir, "slices", "my-account.md"), "---\nstatus: ratified\n---\n# My Account\n\nbody\n");
  const first = await sliceSpecs(join(dir, "toolshed.em"), "my-account");
  assert.equal(first.length, 1);
  assert.deepEqual({ ...first[0]!, ref: { ...first[0]!.ref, version: "v" } }, {
    ref: { kind: "spec", id: "toolshed/my-account", version: "v" },
    title: "My Account",
    path: join("slices", "my-account.md"),
    partOf: { kind: "spec", id: "toolshed" },
  });
  await writeFile(join(dir, "slices", "my-account.md"), "# My Account\n\nbody, changed\n");
  const second = await sliceSpecs(join(dir, "toolshed.em"), "my-account");
  assert.notEqual(second[0]!.ref.version, first[0]!.ref.version, "a changed document is a new version");
  assert.deepEqual(await sliceSpecs(join(dir, "toolshed.em"), "no-such-slice"), []);
});
