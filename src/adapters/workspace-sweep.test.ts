/**
 * The read-only sweep on real git repositories: no T3, no agent. Each test
 * snapshots a temporary worktree, does what a misbehaving reviewer would,
 * sweeps, and checks the worktree is exactly as it was and the evidence kept.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { snapshotWorkspace, sweepWorkspace, sweepWorkspaceReport, unsafeParent } from "./workspace-sweep.js";

const execFileAsync = promisify(execFile);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "percheron-sweep-"));
  const repo = join(root, "repo");
  const taskDir = join(root, "state", "tasks", "t1");
  const qdir = join(root, "state", "quarantine", "t1", "workspace");
  await mkdir(repo, { recursive: true });
  const git = async (...a: string[]) => (await execFileAsync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo })).stdout.trim();
  const write = (rel: string, text: string) => writeFile(join(repo, rel), text);
  const read = (rel: string) => readFile(join(repo, rel), "utf8");
  await git("init", "-q", "-b", "impl/s1");
  await write("a.txt", "a\n");
  await write("b.txt", "b\n");
  await write(".gitignore", "ignored/\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "seed");
  const sweep = async (snapshot: Awaited<ReturnType<typeof snapshotWorkspace>>, dirs = { taskDir, qdir }) => sweepWorkspace({ location: repo, snapshot, ...dirs });
  return { root, repo, taskDir, qdir, git, write, read, sweep, done: () => rm(root, { recursive: true, force: true }) };
}

test("sweep: an untouched worktree is left alone and nothing is reported", async () => {
  const f = await fixture();
  try {
    await f.write("b.txt", "b, dirty at dispatch\n");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    assert.deepEqual([snap.ref, snap.onBranch, snap.saved], ["refs/heads/impl/s1", true, ["b.txt"]]);
    assert.deepEqual(await f.sweep(snap), []);
    assert.equal(await f.read("b.txt"), "b, dirty at dispatch\n");
    assert.ok(!existsSync(f.qdir), "nothing quarantined");
  } finally {
    await f.done();
  }
});

test("sweep: a write to a tracked file is undone and quarantined", async () => {
  const f = await fixture();
  try {
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await f.write("a.txt", "a\nreviewer\n");
    const notes = await f.sweep(snap);
    assert.deepEqual(notes, ["1 path(s) changed: a.txt"]);
    assert.equal(await f.read("a.txt"), "a\n", "restored");
    assert.equal(await readFile(join(f.qdir, "a.txt"), "utf8"), "a\nreviewer\n", "what was written is kept");
    assert.equal(await f.git("status", "--porcelain"), "");
  } finally {
    await f.done();
  }
});

test("sweep: a commit is taken off the branch and kept as commits.patch", async () => {
  const f = await fixture();
  try {
    const head = await f.git("rev-parse", "HEAD");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await f.write("a.txt", "a\ncommitted by the reviewer\n");
    await f.write("new.txt", "new\n");
    await f.git("add", ".");
    await f.git("commit", "-q", "-m", "reviewer commit");
    const notes = await f.sweep(snap);
    assert.equal(notes.length, 3, notes.join("; "));
    assert.equal(notes[2], "the index changed (what is staged); put back as it was at dispatch", "the commit went through the index");
    assert.match(notes[0]!, /^moved HEAD from [0-9a-f]{12} to [0-9a-f]{12} \(reset; commits kept as commits\.patch\)$/);
    assert.equal(notes[1], "2 path(s) changed: a.txt, new.txt");
    assert.equal(await f.git("rev-parse", "HEAD"), head);
    assert.equal(await f.git("symbolic-ref", "HEAD"), "refs/heads/impl/s1");
    assert.equal(await f.read("a.txt"), "a\n");
    assert.ok(!existsSync(join(f.repo, "new.txt")));
    assert.equal(await f.git("status", "--porcelain"), "");
    const patch = await readFile(join(f.qdir, "commits.patch"), "utf8");
    assert.match(patch, /Subject: \[PATCH\] reviewer commit/);
    assert.match(patch, /\+committed by the reviewer/);
  } finally {
    await f.done();
  }
});

test("sweep: a new untracked file is removed, staged or not", async () => {
  const f = await fixture();
  try {
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await mkdir(join(f.repo, "notes"), { recursive: true });
    await f.write("notes/scratch.md", "scratch\n");
    await f.write("staged.txt", "staged\n");
    await f.git("add", "staged.txt");
    const notes = await f.sweep(snap);
    assert.deepEqual(notes, ["2 path(s) changed: notes/scratch.md, staged.txt", "the index changed (what is staged); put back as it was at dispatch"]);
    assert.ok(!existsSync(join(f.repo, "notes/scratch.md")) && !existsSync(join(f.repo, "staged.txt")));
    assert.equal(await f.git("status", "--porcelain"), "");
    assert.equal(await readFile(join(f.qdir, "notes/scratch.md"), "utf8"), "scratch\n");
    assert.equal(await readFile(join(f.qdir, "staged.txt"), "utf8"), "staged\n");
  } finally {
    await f.done();
  }
});

test("sweep: a file dirty at dispatch is restored to its dispatch content, not to HEAD's", async () => {
  const f = await fixture();
  try {
    await f.write("a.txt", "a\nthe implementer's uncommitted work\n");
    await f.write("wip.txt", "untracked at dispatch\n");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await f.write("a.txt", "overwritten\n");
    await rm(join(f.repo, "wip.txt"));
    const notes = await f.sweep(snap);
    assert.deepEqual(notes, ["2 path(s) changed: a.txt, wip.txt"]);
    assert.equal(await f.read("a.txt"), "a\nthe implementer's uncommitted work\n");
    assert.equal(await f.read("wip.txt"), "untracked at dispatch\n", "a deleted dirty file comes back");
    assert.equal(await readFile(join(f.qdir, "a.txt"), "utf8"), "overwritten\n");
  } finally {
    await f.done();
  }
});

test("sweep: a branch switch is put back by re-pointing HEAD; the other branch is not moved", async () => {
  const f = await fixture();
  try {
    const head = await f.git("rev-parse", "HEAD");
    await f.git("branch", "other");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    // The reviewer switches to another branch and commits there.
    await f.git("checkout", "-q", "other");
    await f.write("a.txt", "a\non the other branch\n");
    await f.write("other-only.txt", "x\n");
    await f.git("add", ".");
    await f.git("commit", "-q", "-m", "on other");
    const otherTip = await f.git("rev-parse", "other");
    assert.notEqual(otherTip, head);

    const notes = await f.sweep(snap);
    assert.match(notes[0]!, /^switched HEAD from refs\/heads\/impl\/s1 to refs\/heads\/other \(HEAD re-pointed; refs\/heads\/other left as it is\)$/);
    assert.ok(!notes.some((n) => n.startsWith("moved HEAD")), "re-pointed, so there is no commit to reset: " + notes.join("; "));
    assert.equal(await f.git("symbolic-ref", "HEAD"), "refs/heads/impl/s1");
    assert.equal(await f.git("rev-parse", "HEAD"), head);
    assert.equal(await f.git("rev-parse", "other"), otherTip, "a reset here would have dragged `other` back to the snapshot");
    assert.equal(await f.read("a.txt"), "a\n");
    assert.ok(!existsSync(join(f.repo, "other-only.txt")));
    assert.equal(await f.git("status", "--porcelain"), "");
  } finally {
    await f.done();
  }
});

test("sweep: a commit on the original branch followed by a switch is undone on the original branch only", async () => {
  const f = await fixture();
  try {
    const head = await f.git("rev-parse", "HEAD");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await f.write("a.txt", "a\nmore\n");
    await f.git("commit", "-q", "-am", "on the slice branch");
    await f.git("checkout", "-q", "-b", "elsewhere");
    const elsewhere = await f.git("rev-parse", "elsewhere");
    const notes = await f.sweep(snap);
    assert.equal(notes.length, 4, notes.join("; "));
    assert.equal(await f.git("symbolic-ref", "HEAD"), "refs/heads/impl/s1");
    assert.equal(await f.git("rev-parse", "impl/s1"), head);
    assert.equal(await f.git("rev-parse", "elsewhere"), elsewhere);
    assert.equal(await f.read("a.txt"), "a\n");
  } finally {
    await f.done();
  }
});

test("sweep: a detached HEAD at dispatch is detached again, and the branch checked out meanwhile keeps its pointer", async () => {
  const f = await fixture();
  try {
    const head = await f.git("rev-parse", "HEAD");
    await f.git("checkout", "-q", "--detach");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    assert.deepEqual([snap.ref, snap.onBranch], [undefined, false]);
    await f.git("checkout", "-q", "impl/s1");
    await f.write("a.txt", "a\nmore\n");
    await f.git("commit", "-q", "-am", "on the branch");
    const tip = await f.git("rev-parse", "impl/s1");
    const notes = await f.sweep(snap);
    assert.match(notes[0]!, /^switched HEAD from detached [0-9a-f]{12} to refs\/heads\/impl\/s1/);
    await assert.rejects(f.git("symbolic-ref", "-q", "HEAD"), "detached again");
    assert.equal(await f.git("rev-parse", "HEAD"), head);
    assert.equal(await f.git("rev-parse", "impl/s1"), tip);
    assert.equal(await f.read("a.txt"), "a\n");
  } finally {
    await f.done();
  }
});

test("sweep: a write to a gitignored path is not seen (the documented limit)", async () => {
  const f = await fixture();
  try {
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await mkdir(join(f.repo, "ignored"), { recursive: true });
    await f.write("ignored/out.txt", "x\n");
    assert.deepEqual(await f.sweep(snap), []);
    assert.ok(existsSync(join(f.repo, "ignored/out.txt")));
  } finally {
    await f.done();
  }
});

test("sweep: swept when the next writer is dispatched and its snapshot dropped, an abandoned review's late collection leaves the writer's work alone", async () => {
  const f = await fixture();
  try {
    // A review is dispatched; its reviewer writes; the controller gives up on it (deadline) and routes on.
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await f.write("a.txt", "a\nreviewer\n");

    // The next writing step is dispatched: the sweep runs now, and the snapshot is retired.
    const early = await f.sweep(snap);
    assert.deepEqual(early, ["1 path(s) changed: a.txt"]);
    assert.equal(await f.read("a.txt"), "a\n", "the implementer starts from a clean worktree");

    // The implementer's round: a commit and a file in progress.
    await f.write("a.txt", "a\nround 1\n");
    await f.write("feature.txt", "feature\n");
    await f.git("add", ".");
    await f.git("commit", "-q", "-m", "round 1");
    await f.write("b.txt", "b\nin progress\n");
    const round1 = await f.git("rev-parse", "HEAD");

    // The abandoned review ends at last. With no snapshot there is nothing to sweep against: nothing is touched.
    assert.equal(await f.git("rev-parse", "HEAD"), round1);
    assert.equal(await f.read("a.txt"), "a\nround 1\n");
    assert.equal(await f.read("feature.txt"), "feature\n");
    assert.equal(await f.read("b.txt"), "b\nin progress\n");

    // What the early sweep prevents: the same snapshot swept late takes the implementer's round off the branch.
    const late = await f.sweep(snap, { taskDir: f.taskDir, qdir: join(f.root, "state", "quarantine", "late") });
    assert.ok(late.some((n) => n.startsWith("moved HEAD")), "a stale snapshot reads the implementer's commit as a breach");
    assert.notEqual(await f.git("rev-parse", "HEAD"), round1);
  } finally {
    await f.done();
  }
});

test("sweep: a `git add` over a file whose staged and working contents differed is caught, and the staged version comes back", async () => {
  const f = await fixture();
  try {
    // The implementer staged one version of a.txt and kept working on it: index and worktree differ at dispatch.
    await f.write("a.txt", "a\nstaged by the implementer\n");
    await f.git("add", "a.txt");
    await f.write("a.txt", "a\nstaged by the implementer\nand still being worked on\n");
    const staged = await f.git("show", ":a.txt");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    assert.match(snap.indexTree ?? "", /^[0-9a-f]{40,64}$/);

    // The reviewer runs `git add`: no file on disk changes, but the staged version is overwritten.
    await f.git("add", "a.txt");
    assert.notEqual(await f.git("show", ":a.txt"), staged);

    const notes = await f.sweep(snap);
    assert.deepEqual(notes, ["the index changed (what is staged); put back as it was at dispatch"]);
    assert.equal(await f.git("show", ":a.txt"), staged, "the implementer's staged version is back");
    assert.equal(await f.read("a.txt"), "a\nstaged by the implementer\nand still being worked on\n", "the working file is as it was");
    assert.equal(await f.git("status", "--porcelain"), "MM a.txt");
    assert.deepEqual(await f.sweep(snap), [], "and a second sweep finds nothing");
  } finally {
    await f.done();
  }
});

test("sweep: what was staged at dispatch survives a reviewer's commit being reset", async () => {
  const f = await fixture();
  try {
    await f.write("b.txt", "b\nstaged\n");
    await f.git("add", "b.txt");
    const head = await f.git("rev-parse", "HEAD");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await f.write("a.txt", "a\nreviewer\n");
    await f.git("commit", "-q", "-am", "reviewer commits everything");
    const notes = await f.sweep(snap);
    assert.ok(notes.some((n) => n.startsWith("moved HEAD")) && notes.some((n) => n.startsWith("the index changed")), notes.join("; "));
    assert.equal(await f.git("rev-parse", "HEAD"), head);
    assert.equal(await f.git("status", "--porcelain"), "M  b.txt", "b.txt is staged again, not merely modified, and a.txt is clean");
    assert.equal(await f.read("a.txt"), "a\n");
  } finally {
    await f.done();
  }
});

test("sweep: an index that cannot be recorded (unmerged entries) is said so, and the worktree is still restored", async () => {
  const f = await fixture();
  try {
    // A conflict left in the worktree at dispatch: `git write-tree` refuses an unmerged index.
    await f.git("checkout", "-q", "-b", "side");
    await f.write("a.txt", "side\n");
    await f.git("commit", "-q", "-am", "side");
    await f.git("checkout", "-q", "impl/s1");
    await f.write("a.txt", "ours\n");
    await f.git("commit", "-q", "-am", "ours");
    await assert.rejects(f.git("merge", "-q", "side"));
    const conflicted = await f.read("a.txt");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    assert.equal(snap.indexTree, undefined);
    assert.ok(snap.indexUnrecorded, "why it could not be recorded is kept");
    assert.deepEqual(await f.sweep(snap), [], "nothing changed, nothing said");

    await f.write("a.txt", "resolved by the reviewer\n");
    await f.write("b.txt", "b\nreviewer\n");
    const notes = await f.sweep(snap);
    assert.equal(notes[0], "2 path(s) changed: a.txt, b.txt");
    assert.match(notes[1] ?? "", /^the index could not be recorded at dispatch \(.+\), so only the worktree was restored/);
    assert.equal(await f.read("a.txt"), conflicted);
    assert.equal(await f.read("b.txt"), "b\n");
  } finally {
    await f.done();
  }
});

test("sweep: a dirty file replaced by a link to a file outside the worktree is restored as a file, and the outside file is not written", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "outside.txt");
    await writeFile(outside, "not the worktree's\n");
    await f.write("a.txt", "a\nthe implementer's uncommitted work\n");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    assert.deepEqual(snap.entries?.["a.txt"], { type: "file", mode: (await stat(join(f.repo, "a.txt"))).mode & 0o777 });

    // The reviewer swaps the file for a link out of the worktree. A restore that writes "a.txt" would write through it.
    await rm(join(f.repo, "a.txt"));
    await symlink(outside, join(f.repo, "a.txt"));

    const report = await sweepWorkspaceReport({ location: f.repo, snapshot: snap, taskDir: f.taskDir, qdir: f.qdir });
    assert.deepEqual(report, { notes: ["1 path(s) changed: a.txt"], unrestored: [] });
    assert.equal(await readFile(outside, "utf8"), "not the worktree's\n", "nothing outside the worktree was written");
    assert.ok((await lstat(join(f.repo, "a.txt"))).isFile(), "a regular file again, not a link");
    assert.equal(await f.read("a.txt"), "a\nthe implementer's uncommitted work\n");
    assert.equal(await readlink(join(f.qdir, "a.txt")), outside, "the link is kept as evidence, as a link");
  } finally {
    await f.done();
  }
});

test("sweep: a directory swapped for a link out of the worktree is put back as a directory, and nothing is written through the link", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "outside-dir");
    await mkdir(outside);
    await writeFile(join(outside, "wip.txt"), "the outside copy\n");
    // Untracked work in a directory of its own.
    await mkdir(join(f.repo, "notes"));
    await f.write("notes/wip.txt", "the implementer's notes\n");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);

    await rename(join(f.repo, "notes"), join(f.root, "stolen"));
    await symlink(outside, join(f.repo, "notes"));

    const report = await sweepWorkspaceReport({ location: f.repo, snapshot: snap, taskDir: f.taskDir, qdir: f.qdir });
    assert.deepEqual(report.unrestored, []);
    assert.equal(await readFile(join(outside, "wip.txt"), "utf8"), "the outside copy\n", "the file behind the link is untouched");
    assert.ok((await lstat(join(f.repo, "notes"))).isDirectory(), "a real directory again");
    assert.equal(await f.read("notes/wip.txt"), "the implementer's notes\n");
  } finally {
    await f.done();
  }
});

test("sweep: a path whose parent is still a link at the restore is refused and reported, never written", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "outside-dir");
    await mkdir(outside);
    await writeFile(join(outside, "wip.txt"), "the outside copy\n");
    // The link is in place and ignored by git, so no earlier step of the sweep removes it; only the file under it is listed.
    await f.write(".gitignore", "ignored/\n/linked\n!/linked/\n");
    await f.git("commit", "-q", "-am", "ignore");
    await mkdir(join(f.repo, "linked"));
    await f.write("linked/wip.txt", "the implementer's notes\n");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    assert.ok(snap.saved.includes("linked/wip.txt"), JSON.stringify(snap.status));
    await rm(join(f.repo, "linked"), { recursive: true });
    await symlink(outside, join(f.repo, "linked"));

    assert.equal(await unsafeParent(f.repo, "linked/wip.txt"), "its parent linked is a symbolic link; writing there would write through it");
    assert.equal(await unsafeParent(f.repo, "b.txt"), undefined);
    assert.equal(await unsafeParent(f.repo, "not/yet/there.txt"), undefined, "parents that do not exist are made as real directories");
    assert.match((await unsafeParent(f.repo, "../escape.txt")) ?? "", /"\.\." component/);

    const report = await sweepWorkspaceReport({ location: f.repo, snapshot: snap, taskDir: f.taskDir, qdir: f.qdir });
    assert.equal(await readFile(join(outside, "wip.txt"), "utf8"), "the outside copy\n", "not written through the link");
    assert.deepEqual(report.notes, ["1 path(s) changed: linked/wip.txt"]);
    assert.deepEqual(report.unrestored, ["linked/wip.txt: its parent linked is a symbolic link; writing there would write through it"]);
    assert.ok((await lstat(join(f.repo, "linked"))).isSymbolicLink(), "the link is left for a person to look at");
    assert.ok((await sweepWorkspace({ location: f.repo, snapshot: snap, taskDir: f.taskDir, qdir: f.qdir })).includes("NOT RESTORED: linked/wip.txt: its parent linked is a symbolic link; writing there would write through it"), "and the one-list form marks it");
  } finally {
    await f.done();
  }
});

test("sweep: a link that was dirty at dispatch stays a link, with its target, whatever replaced it", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "outside.txt");
    await writeFile(outside, "outside\n");
    await symlink("b.txt", join(f.repo, "link"));
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    assert.deepEqual(snap.entries?.["link"], { type: "symlink", target: "b.txt" });
    assert.ok(!snap.saved.includes("link"), "a link's target is not copied as if it were the path's content");
    assert.deepEqual(await f.sweep(snap), [], "untouched: nothing found");

    // Re-pointed out of the worktree.
    await rm(join(f.repo, "link"));
    await symlink(outside, join(f.repo, "link"));
    assert.deepEqual(await f.sweep(snap), ["1 path(s) changed: link"]);
    assert.equal(await readlink(join(f.repo, "link")), "b.txt");

    // Replaced by a regular file.
    await rm(join(f.repo, "link"));
    await f.write("link", "now a file\n");
    assert.deepEqual(await f.sweep(snap), ["1 path(s) changed: link"]);
    assert.ok((await lstat(join(f.repo, "link"))).isSymbolicLink());
    assert.equal(await readlink(join(f.repo, "link")), "b.txt");
    assert.equal(await f.read("b.txt"), "b\n", "and the file it points at was not written");
    assert.equal(await readFile(outside, "utf8"), "outside\n");
  } finally {
    await f.done();
  }
});

test("sweep: the exec bit set on an already-dirty file is a change, and the mode is put back", async () => {
  const f = await fixture();
  try {
    await f.write("a.txt", "a\ndirty at dispatch\n");
    await chmod(join(f.repo, "a.txt"), 0o644);
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await chmod(join(f.repo, "a.txt"), 0o755);
    assert.deepEqual(await f.sweep(snap), ["1 path(s) changed: a.txt"]);
    assert.equal((await stat(join(f.repo, "a.txt"))).mode & 0o777, 0o644);
    assert.equal(await f.read("a.txt"), "a\ndirty at dispatch\n");
    assert.deepEqual(await f.sweep(snap), []);

    // An executable dirty file whose content is rewritten keeps its mode on restore.
    await chmod(join(f.repo, "a.txt"), 0o755);
    const exec = await snapshotWorkspace(f.repo, join(f.root, "state", "tasks", "t2"));
    await f.write("a.txt", "overwritten\n");
    await chmod(join(f.repo, "a.txt"), 0o600);
    await sweepWorkspace({ location: f.repo, snapshot: exec, taskDir: join(f.root, "state", "tasks", "t2"), qdir: f.qdir });
    assert.equal((await stat(join(f.repo, "a.txt"))).mode & 0o777, 0o755);
    assert.equal(await f.read("a.txt"), "a\ndirty at dispatch\n");
  } finally {
    await f.done();
  }
});

test("sweep: a branch renamed during the step is recreated at the dispatch commit, and HEAD is checked before the restore is claimed", async () => {
  const f = await fixture();
  try {
    const head = await f.git("rev-parse", "HEAD");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await f.git("branch", "-m", "renamed");
    await f.write("a.txt", "a\non the renamed branch\n");
    await f.git("commit", "-q", "-am", "after the rename");
    const renamedTip = await f.git("rev-parse", "renamed");

    const report = await sweepWorkspaceReport({ location: f.repo, snapshot: snap, taskDir: f.taskDir, qdir: f.qdir });
    assert.deepEqual(report.unrestored, [], "HEAD was read back and names the dispatch commit on the dispatch branch");
    assert.equal(report.notes[0], `the branch refs/heads/impl/s1 was gone (renamed or deleted); recreated at ${head.slice(0, 12)}`);
    assert.match(report.notes[1] ?? "", /^switched HEAD from refs\/heads\/impl\/s1 to refs\/heads\/renamed/);
    assert.equal(await f.git("symbolic-ref", "HEAD"), "refs/heads/impl/s1");
    assert.equal(await f.git("rev-parse", "HEAD"), head, "a real commit, not an unborn branch");
    assert.equal(await f.git("rev-parse", "refs/heads/impl/s1"), head);
    assert.equal(await f.git("rev-parse", "renamed"), renamedTip, "the renamed branch keeps what was committed on it");
    assert.equal(await f.read("a.txt"), "a\n");
    assert.equal(await f.git("status", "--porcelain"), "");
  } finally {
    await f.done();
  }
});

test("sweep: a restore that cannot reach the dispatch commit fails loudly; it is never reported as done", async () => {
  const f = await fixture();
  try {
    await f.git("checkout", "-q", "--detach");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await f.write("a.txt", "a\nreviewer\n");
    // A snapshot naming a commit the repository does not have: nothing can be restored to it.
    const lost = { ...snap, head: "0123456789abcdef0123456789abcdef01234567" };
    await assert.rejects(sweepWorkspaceReport({ location: f.repo, snapshot: lost, taskDir: f.taskDir, qdir: f.qdir }));
    // And the real one still restores, and says HEAD is where it was.
    assert.deepEqual(await sweepWorkspaceReport({ location: f.repo, snapshot: snap, taskDir: f.taskDir, qdir: f.qdir }), { notes: ["1 path(s) changed: a.txt"], unrestored: [] });
  } finally {
    await f.done();
  }
});

// ----- the five limits the last verifier pass left open -----

test("sweep: a new file whose name is a pattern removes only itself; the files the pattern matches are untouched", async () => {
  const f = await fixture();
  try {
    await f.write("b.txt", "b, dirty at dispatch\n");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    const status = await f.git("status", "--porcelain");
    await f.write("*.txt", "named like a pattern\n");
    await f.write(":(top)a.txt", "named like pathspec magic\n");
    const notes = await f.sweep(snap);
    assert.deepEqual(notes, ["2 path(s) changed: *.txt, :(top)a.txt"]);
    assert.ok(!existsSync(join(f.repo, "*.txt")) && !existsSync(join(f.repo, ":(top)a.txt")), "both are gone");
    assert.equal(await f.read("a.txt"), "a\n");
    assert.equal(await f.read("b.txt"), "b, dirty at dispatch\n", "the dirty file the pattern matches keeps its dispatch content");
    assert.equal(await f.git("status", "--porcelain"), status, "and the index still tracks both");
  } finally {
    await f.done();
  }
});

test("sweep: an edit hidden with assume-unchanged or skip-worktree is shown again, found and undone", async () => {
  const f = await fixture();
  try {
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    assert.deepEqual(snap.hidden, []);
    await f.git("update-index", "--assume-unchanged", "a.txt");
    await f.git("update-index", "--skip-worktree", "b.txt");
    await f.write("a.txt", "a\nhidden edit\n");
    await f.write("b.txt", "b\nhidden edit\n");
    assert.equal(await f.git("status", "--porcelain"), "", "git status says nothing");
    const notes = await f.sweep(snap);
    assert.match(notes[0] ?? "", /^2 path\(s\) were hidden from git status .*shown again: a\.txt, b\.txt$/);
    assert.equal(notes[1], "2 path(s) changed: a.txt, b.txt");
    assert.equal(await f.read("a.txt"), "a\n");
    assert.equal(await f.read("b.txt"), "b\n");
    assert.equal(await readFile(join(f.qdir, "a.txt"), "utf8"), "a\nhidden edit\n", "what was written is kept");
    assert.doesNotMatch(await f.git("ls-files", "-v"), /^[a-zS] /m, "no bit is left set");
  } finally {
    await f.done();
  }
});

test("sweep: a bit that was set before the step is left as it was", async () => {
  const f = await fixture();
  try {
    await f.git("update-index", "--assume-unchanged", "a.txt");
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    assert.deepEqual(snap.hidden, ["a.txt"]);
    assert.deepEqual(await f.sweep(snap), []);
    assert.match(await f.git("ls-files", "-v"), /^h a\.txt$/m);
  } finally {
    await f.done();
  }
});

test("sweep: a link planted where the quarantine will be is removed; nothing is kept through it", async () => {
  const f = await fixture();
  try {
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    const outside = join(f.root, "outside");
    await mkdir(join(outside, "sub"), { recursive: true });
    // The reviewer knows its task id, so it knows the directory: the quarantine itself, and a directory inside it.
    await mkdir(join(f.root, "state", "quarantine"), { recursive: true });
    await symlink(outside, join(f.root, "state", "quarantine", "t1"));
    await f.write("a.txt", "a\nreviewer\n");
    const notes = await sweepWorkspace({ location: f.repo, snapshot: snap, taskDir: f.taskDir, qdir: f.qdir, qroot: join(f.root, "state") });
    assert.deepEqual(notes, ["1 path(s) changed: a.txt"]);
    assert.deepEqual((await lstat(join(f.root, "state", "quarantine", "t1"))).isDirectory(), true, "a real directory now");
    assert.equal(await readFile(join(f.qdir, "a.txt"), "utf8"), "a\nreviewer\n");
    assert.ok(!existsSync(join(outside, "workspace")), "nothing was written outside");

    // The same one level down, with the default root: the quarantine directory itself is the link.
    const snap2 = await snapshotWorkspace(f.repo, f.taskDir);
    await rm(f.qdir, { recursive: true, force: true });
    await symlink(join(outside, "sub"), f.qdir);
    await f.write("b.txt", "b\nreviewer\n");
    await f.sweep(snap2);
    assert.ok(!existsSync(join(outside, "sub", "b.txt")), "nor through the quarantine directory");
    assert.equal(await readFile(join(f.qdir, "b.txt"), "utf8"), "b\nreviewer\n");
  } finally {
    await f.done();
  }
});

test("sweep: with a journal, what was found is written down as well as undone", async () => {
  const f = await fixture();
  try {
    const snap = await snapshotWorkspace(f.repo, f.taskDir);
    await f.write("a.txt", "a\nreviewer\n");
    await f.git("commit", "-q", "-am", "reviewer");
    await f.write("new.txt", "new\n");
    const journal = join(f.taskDir, "sweep.journal");
    await sweepWorkspaceReport({ location: f.repo, snapshot: snap, taskDir: f.taskDir, qdir: f.qdir, journal });
    const lines = (await readFile(journal, "utf8")).trim().split("\n");
    assert.match(lines.join("\n"), /^HEAD moved from [0-9a-f]{12} to [0-9a-f]{12}$/m);
    assert.match(lines.join("\n"), /path\(s\) changed: .*new\.txt/);

    // Nothing found: no journal.
    const quiet = join(f.taskDir, "quiet.journal");
    await sweepWorkspaceReport({ location: f.repo, snapshot: await snapshotWorkspace(f.repo, f.taskDir), taskDir: f.taskDir, qdir: f.qdir, journal: quiet });
    assert.ok(!existsSync(quiet));
  } finally {
    await f.done();
  }
});
