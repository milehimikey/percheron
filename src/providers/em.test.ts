/**
 * em provider: config parsing and the branch-prefix override (pure parts —
 * everything else shells out to the em CLI).
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { EmProvider, docPaths, resolveBranch, sliceSpecs, startingState, storylines } from "./em.js";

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

test("docPaths: a slice's document is beside the storyline file that declares it, or beside the model when there is none", () => {
  const paths = docPaths({
    model: {
      storylines: [
        { name: "Stock the shed", file: "stock-the-shed/stock-the-shed.em" },
        { name: "Inline", file: "toolshed.em" },
      ],
      slices: [
        { key: "tool-catalog", storyline: "Stock the shed", doc: { found: true, path: "slices/tool-catalog.md" } },
        { key: "inline", storyline: "Inline", doc: { found: true, path: "slices/inline.md" } },
        { key: "no-storyline", doc: { found: true, path: "slices/no-storyline.md" } },
        { key: "no-doc", storyline: "Stock the shed", doc: { found: false, path: null } },
      ],
    },
  });
  assert.deepEqual([...paths], [
    ["tool-catalog", "stock-the-shed/slices/tool-catalog.md"],
    ["inline", "slices/inline.md"],
    ["no-storyline", "slices/no-storyline.md"],
  ]);
  assert.deepEqual([...docPaths({})], []);
});

test("storylines: each slice's storyline by key; a slice declared outside any has none", () => {
  const by = storylines({
    model: {
      slices: [
        { key: "tool-catalog", storyline: "Stock the shed" },
        { key: "my-loans", storyline: "Borrow a tool" },
        { key: "no-storyline" },
        { key: "blank", storyline: "" },
      ],
    },
  });
  assert.deepEqual([...by], [["tool-catalog", "Stock the shed"], ["my-loans", "Borrow a tool"]]);
  assert.deepEqual([...storylines({})], []);
});

test("sliceSpecs: reads the document where docPaths says it is, and records that path", async () => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "em-specs-"));
  await mkdir(join(dir, "stock-the-shed", "slices"), { recursive: true });
  await writeFile(join(dir, "stock-the-shed", "slices", "tool-catalog.md"), "# Slice: Tool Catalog\n");
  assert.deepEqual(await sliceSpecs(join(dir, "toolshed.em"), "tool-catalog"), [], "not beside the model");
  const [spec] = await sliceSpecs(join(dir, "toolshed.em"), "tool-catalog", "stock-the-shed/slices/tool-catalog.md");
  assert.equal(spec!.path, "stock-the-shed/slices/tool-catalog.md");
  assert.equal(spec!.ref.id, "toolshed/tool-catalog");
});

test("startingState: an inferred `merged` on a document with a ratified version waiting is not adopted", () => {
  assert.equal(startingState({ state: "merged", stateInferred: true, docStatus: "ready-to-implement" }), null);
  assert.equal(startingState({ state: "merged", stateInferred: true, docStatus: "implemented" }), "merged");
  assert.equal(startingState({ state: "merged", stateInferred: false, docStatus: "ready-to-implement" }), "merged", "the Ledger's own record is kept");
  assert.equal(startingState({ state: "building", stateInferred: false, docStatus: "ready-to-implement" }), "building");
  assert.equal(startingState({ state: null }), null);
});

test("parseConfig: base is optional and must be a branch name", () => {
  const p = new EmProvider();
  assert.equal(p.parseConfig({ model: "m.em", engagement: "e", base: "feature/maintenance-build-2026-11" }).base, "feature/maintenance-build-2026-11");
  assert.equal(p.parseConfig({ model: "m.em", engagement: "e" }).base, undefined);
  assert.throws(() => p.parseConfig({ model: "m.em", engagement: "e", base: "not a branch" }), /base/);
});

test("paths are handed over as a workspace reads them, and a context document that is there is not reported missing (#53)", async () => {
  const { mkdtemp, mkdir, writeFile, chmod } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  // A repository with the spec in one directory and the model in another, as in the run that found this.
  const root = await mkdtemp(join(tmpdir(), "em-paths-"));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "percheron"));
  await mkdir(join(root, "model", "slices"), { recursive: true });
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "model", "slices", "place-hold.md"), "# Place Hold\n");
  await writeFile(join(root, "model", "constitution.md"), "# Rules\n");
  await writeFile(join(root, "docs", "nfr.md"), "# NFR\n");
  const plan = {
    engagementPlanSchemaVersion: "1.4",
    slices: [],
    context: ["docs/nfr.md", "docs/gone.md"],
    preflight: [
      { kind: "context-missing", subject: "docs/nfr.md", slices: ["place-hold"], message: 'context document "docs/nfr.md" does not exist' },
      { kind: "context-missing", subject: "docs/gone.md", slices: ["place-hold"], message: 'context document "docs/gone.md" does not exist' },
    ],
  };
  const em = join(root, "em");
  await writeFile(em, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(plan)}\nJSON\n`);
  await chmod(em, 0o755);

  const cwd = process.cwd();
  process.chdir(join(root, "percheron")); // the controller runs the provider from the spec's directory
  try {
    const p = new EmProvider();
    const config = p.parseConfig({ model: "../model/shop.em", engagement: "build", emBin: em });
    const issues = await p.preflight(config);
    assert.deepEqual(issues.map((i) => i.detail.split(" [")[0]), ['context document "docs/gone.md" does not exist'], "only the document that is really absent is reported");
    const ctx = await p.nodeContext(config, { key: "place-hold", dependsOn: [], meta: {}, specs: [{ ref: { kind: "spec", id: "shop/place-hold" }, path: "slices/place-hold.md" }] });
    assert.deepEqual(ctx.briefRefs, ["model/slices/place-hold.md", "model/constitution.md", "docs/nfr.md"], "each path is read from the repository root, where the agent starts");
    assert.deepEqual(p.statePaths(config), ["../model/engagements/build.md"]);
  } finally {
    process.chdir(cwd);
  }
});
