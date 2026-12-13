/**
 * The main-checkout sweep on a real repository: what a task wrote outside its
 * workspace is moved to quarantine as it was found, and the checkout put back.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkoutStatus, sweepCheckout } from "./checkout-sweep.js";

const execFileAsync = promisify(execFile);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "percheron-checkout-"));
  const repo = join(root, "repo");
  const stateDir = join(repo, ".percheron");
  await mkdir(repo, { recursive: true });
  const git = async (...a: string[]) => (await execFileAsync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo })).stdout.trim();
  await git("init", "-q", "-b", "main");
  await writeFile(join(repo, "a.txt"), "a\n");
  await writeFile(join(repo, "b.txt"), "b\n");
  await writeFile(join(repo, ".gitignore"), ".percheron/\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "seed");
  const sweep = async (snapshot: string[], extra: { journal?: string } = {}) =>
    sweepCheckout({ repoRoot: repo, stateDir, snapshot, taskId: "t1", workspace: "/the/workspace", concurrent: async () => [], ...extra });
  return { root, repo, stateDir, qdir: join(stateDir, "quarantine", "t1"), git, sweep, done: () => rm(root, { recursive: true, force: true }) };
}

test("checkout sweep: a tracked file replaced by a link is kept as a link; what it points at is not copied", async () => {
  const f = await fixture();
  try {
    const secret = join(f.root, "secret.txt");
    await writeFile(secret, "not for the quarantine\n");
    const snapshot = await checkoutStatus(f.repo, f.stateDir);
    await rm(join(f.repo, "a.txt"));
    await symlink(secret, join(f.repo, "a.txt"));
    const violations = await f.sweep(snapshot);
    assert.match(violations[0] ?? "", /^workspace-escape: 1 path\(s\) written to the main checkout/);
    const kept = await lstat(join(f.qdir, "a.txt"));
    assert.ok(kept.isSymbolicLink(), "kept as the link it was");
    assert.equal(await readlink(join(f.qdir, "a.txt")), secret);
    assert.equal(await readFile(join(f.repo, "a.txt"), "utf8"), "a\n", "the checkout has its file back");
    assert.equal(await readFile(secret, "utf8"), "not for the quarantine\n");
  } finally {
    await f.done();
  }
});

test("checkout sweep: a new file named like a pattern is moved away alone, and the escape is journalled first", async () => {
  const f = await fixture();
  try {
    const snapshot = await checkoutStatus(f.repo, f.stateDir);
    await writeFile(join(f.repo, "b.txt"), "b\nstray edit\n");
    await writeFile(join(f.repo, "*.txt"), "named like a pattern\n");
    const journal = join(f.stateDir, "tasks", "t1", "sweep-checkout.journal");
    await f.sweep(snapshot, { journal });
    assert.equal(await readFile(join(f.repo, "a.txt"), "utf8"), "a\n");
    assert.equal(await readFile(join(f.repo, "b.txt"), "utf8"), "b\n");
    assert.ok(!existsSync(join(f.repo, "*.txt")));
    assert.equal(await f.git("status", "--porcelain"), "");
    assert.equal(await readFile(join(f.qdir, "*.txt"), "utf8"), "named like a pattern\n");
    assert.match(await readFile(journal, "utf8"), /^2 path\(s\) written to the main checkout: b\.txt, \*\.txt\n$/);
  } finally {
    await f.done();
  }
});

test("checkout sweep: a link planted where the quarantine will be is not written through", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "outside");
    await mkdir(outside, { recursive: true });
    const snapshot = await checkoutStatus(f.repo, f.stateDir);
    await mkdir(join(f.stateDir, "quarantine"), { recursive: true });
    await symlink(outside, f.qdir);
    await writeFile(join(f.repo, "stray.txt"), "stray\n");
    await f.sweep(snapshot);
    assert.ok(!existsSync(join(outside, "stray.txt")), "nothing landed outside");
    assert.equal(await readFile(join(f.qdir, "stray.txt"), "utf8"), "stray\n");
  } finally {
    await f.done();
  }
});
