/**
 * The read-only sweep of a workspace, for an executor that cannot deny
 * writes (t3): snapshot a git worktree when a read-only step is dispatched,
 * and at collect undo and quarantine everything that changed since. This is
 * what makes read-only a guarantee there rather than a request.
 *
 * Guarantees:
 *  - After `sweepWorkspace`, HEAD names the branch (or detached commit) and
 *    the commit it did at the snapshot, and every path `git status` reports
 *    then or now has its snapshot content. Whatever was undone is kept under
 *    `qdir` (files as they were found, commits as `commits.patch`).
 *  - The index is put back too: its tree is recorded at the snapshot
 *    (`git write-tree`) and read back at the sweep, so what was staged then
 *    is staged again, and a `git add` during the step is seen even where
 *    the file on disk never changed. Where the index could not be recorded
 *    (unmerged entries), only the worktree is restored, and the sweep says so.
 *  - A path is put back as what it was, never through a link: its type
 *    (regular file with its mode, or symbolic link with its target) is
 *    recorded with lstat, whatever stands there at the sweep is removed
 *    without following it, and it is recreated as that type. A path whose
 *    parent directory has become a symbolic link, or resolves outside the
 *    worktree, is NOT written: the sweep says so instead. So nothing
 *    outside the worktree is ever written by a restore.
 *  - What could not be put back is reported as such, not passed over: a
 *    failed read of HEAD is a failure, never taken for the expected commit,
 *    and HEAD is read again at the end and must name the snapshot's commit.
 *    A branch that is gone (renamed, deleted) is recreated at that commit.
 *  - A branch switch is undone by re-pointing HEAD only. The branch that was
 *    switched to keeps its pointer and whatever was committed on it.
 *  - Nothing is touched when nothing changed, and the notes are then empty.
 *
 * Not covered: paths git ignores. `git status` does not list them, so a
 * write to one is neither seen nor undone.
 *
 * A snapshot is good only until the next writer: sweeping against it later
 * takes that writer's work for a breach and undoes it. The caller must sweep
 * (or drop the snapshot) before a writing step starts in the same worktree.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, copyFile, lstat, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

const execFileAsync = promisify(execFile);

export interface WorkspaceSnapshot {
  head: string;
  /** The branch HEAD pointed at (`refs/heads/…`); absent when HEAD was detached, or in a snapshot older than this field. */
  ref?: string;
  /** False: HEAD was detached. Absent in a snapshot older than this field, where the branch is then not checked. */
  onBranch?: boolean;
  /**
   * The index as a tree (`git write-tree`). Absent with `indexUnrecorded`
   * set: it could not be written (unmerged entries), and the index is then
   * neither compared nor restored. Both absent in a snapshot older than these fields.
   */
  indexTree?: string;
  indexUnrecorded?: string;
  /** `XY path` lines, sorted. */
  status: string[];
  /** Paths that were dirty and regular files at dispatch, copied under `<taskDir>/snapshot/`. */
  saved: string[];
  /**
   * What each dirty path present at dispatch was, by lstat: a regular file
   * with its permission bits, a symbolic link with its target, or something
   * else (a directory, a nested repository), which is left alone. Absent in
   * a snapshot older than this field: `saved` paths are then plain files
   * whose mode is not compared.
   */
  entries?: Record<string, PathEntry>;
}

export type PathEntry = { type: "file"; mode: number } | { type: "symlink"; target: string } | { type: "other" };

/** What a sweep found and did. */
export interface SweepReport {
  /** One note per kind of change found; empty when the worktree is as it was. */
  notes: string[];
  /** What could NOT be put back, and why. Empty: the worktree is as it was at the snapshot. */
  unrestored: string[];
}

/** What stands at a path, without following a link. Undefined: nothing. */
async function entryAt(abs: string): Promise<PathEntry | undefined> {
  const st = await lstat(abs).catch(() => null);
  if (!st) return undefined;
  if (st.isSymbolicLink()) return { type: "symlink", target: await readlink(abs) };
  if (st.isFile()) return { type: "file", mode: st.mode & 0o777 };
  return { type: "other" };
}

/**
 * Why `rel` must not be written under `loc`, or undefined when it may be:
 * every parent directory that exists must be a real directory, not a link,
 * and must resolve inside the worktree. Parents that do not exist yet are
 * made by the caller, as real directories.
 */
export async function unsafeParent(loc: string, rel: string): Promise<string | undefined> {
  const parts = rel.split("/").slice(0, -1);
  let at = loc;
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") return `its path has a "${part || "empty"}" component`;
    at = join(at, part);
    const st = await lstat(at).catch(() => null);
    if (!st) return undefined;
    if (st.isSymbolicLink()) return `its parent ${at.slice(loc.length + 1)} is a symbolic link; writing there would write through it`;
    if (!st.isDirectory()) return `its parent ${at.slice(loc.length + 1)} is not a directory`;
  }
  const [root, real] = await Promise.all([realpath(loc), realpath(at)]);
  if (real !== root && !real.startsWith(root + sep)) return `its parent resolves to ${real}, outside the worktree`;
  return undefined;
}

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;
}

const firstLine = (err: unknown): string => {
  const e = err as { stderr?: string; message?: string };
  return (e.stderr || e.message || String(err)).trim().split("\n")[0] ?? "";
};

async function worktreeStatus(location: string): Promise<string[]> {
  const out = await git(location, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  return out.split("\0").filter((l) => l.length > 3).sort();
}

/** The branch HEAD points at, or undefined when it is detached. */
async function symbolicRef(location: string): Promise<string | undefined> {
  return (await git(location, ["symbolic-ref", "-q", "HEAD"]).catch(() => "")).trim() || undefined;
}

async function sameContent(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([readFile(a), readFile(b)]);
    return x.equals(y);
  } catch {
    return false;
  }
}

/** The index as a tree, or why it cannot be written as one. */
async function indexTree(location: string): Promise<{ tree: string } | { why: string }> {
  try {
    return { tree: (await git(location, ["write-tree"])).trim() };
  } catch (err) {
    return { why: firstLine(err) || "git write-tree failed" };
  }
}

/** HEAD, its branch, the index, status, and every dirty path's type, mode and content, so the worktree can be put back exactly. */
export async function snapshotWorkspace(location: string, taskDir: string): Promise<WorkspaceSnapshot> {
  const head = (await git(location, ["rev-parse", "HEAD"])).trim();
  const ref = await symbolicRef(location);
  const index = await indexTree(location);
  const status = await worktreeStatus(location);
  const saved: string[] = [];
  const entries: Record<string, PathEntry> = {};
  for (const line of status) {
    const rel = line.slice(3);
    const abs = join(location, rel);
    const entry = await entryAt(abs);
    if (!entry) continue;
    entries[rel] = entry;
    // Only a regular file's content is copied: a link is kept as its target, never read through.
    if (entry.type !== "file") continue;
    const dest = join(taskDir, "snapshot", rel);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(abs, dest);
    saved.push(rel);
  }
  return { head, ...(ref ? { ref } : {}), onBranch: !!ref, ...("tree" in index ? { indexTree: index.tree } : { indexUnrecorded: index.why }), status, saved, entries };
}

/**
 * Put the worktree at `location` back to `snapshot`, keeping what is undone
 * under `qdir`. `taskDir` is the one given to `snapshotWorkspace`. Returns
 * what was found, and separately what could not be put back.
 */
export async function sweepWorkspaceReport(o: { location: string; snapshot: WorkspaceSnapshot; taskDir: string; qdir: string }): Promise<SweepReport> {
  const { location: loc, snapshot: snap, taskDir, qdir } = o;
  const notes: string[] = [];
  const unrestored: string[] = [];

  // The index as it was found, before anything below rewrites it. A staged
  // change shows here even when no file on disk differs from its snapshot.
  const indexFound = snap.indexTree ? await indexTree(loc) : undefined;
  const indexChanged = indexFound !== undefined && (!("tree" in indexFound) || indexFound.tree !== snap.indexTree);

  // A branch switch first: HEAD is re-pointed, so the reset below moves the
  // original branch and never the one that was switched to.
  if (snap.onBranch !== undefined) {
    if (snap.ref) {
      // Renamed or deleted: the branch is made again where it stood. Re-pointing HEAD at a ref that is not there would leave it unborn.
      const there = await git(loc, ["rev-parse", "--verify", "-q", `${snap.ref}^{commit}`]).then(() => true, () => false);
      if (!there) {
        await git(loc, ["update-ref", snap.ref, snap.head]);
        notes.push(`the branch ${snap.ref} was gone (renamed or deleted); recreated at ${snap.head.slice(0, 12)}`);
      }
    }
    const ref = await symbolicRef(loc);
    if (ref !== snap.ref) {
      if (snap.ref) await git(loc, ["symbolic-ref", "HEAD", snap.ref]);
      else await git(loc, ["update-ref", "--no-deref", "HEAD", snap.head]);
      notes.push(`switched HEAD from ${snap.ref ?? `detached ${snap.head.slice(0, 12)}`} to ${ref ?? "a detached commit"} (HEAD re-pointed; ${ref ?? "nothing else"} left as it is)`);
    }
  }

  // A HEAD that cannot be read is a failure to report, never the commit hoped for.
  const head = await git(loc, ["rev-parse", "--verify", "HEAD^{commit}"]).then((out) => out.trim(), () => undefined);
  if (head !== undefined && head !== snap.head) {
    await mkdir(qdir, { recursive: true });
    const patch = await git(loc, ["format-patch", "--stdout", `${snap.head}..${head}`]).catch(() => "");
    await writeFile(join(qdir, "commits.patch"), patch);
    await git(loc, ["reset", "-q", "--mixed", snap.head]);
    notes.push(`moved HEAD from ${snap.head.slice(0, 12)} to ${head.slice(0, 12)} (reset; commits kept as commits.patch)`);
  }

  const was = (rel: string): PathEntry | undefined => snap.entries?.[rel] ?? (snap.saved.includes(rel) ? { type: "file", mode: -1 } : undefined);
  const before = new Map(snap.status.map((l) => [l.slice(3), l.slice(0, 2)]));
  const now = new Map((await worktreeStatus(loc)).map((l) => [l.slice(3), l.slice(0, 2)]));
  const changed: string[] = [];
  for (const rel of new Set([...before.keys(), ...now.keys()])) {
    if (!before.has(rel) || !now.has(rel)) { changed.push(rel); continue; }
    const then = was(rel);
    const cur = await entryAt(join(loc, rel));
    if (then?.type !== cur?.type) changed.push(rel);
    else if (then?.type === "symlink" && cur?.type === "symlink" && then.target !== cur.target) changed.push(rel);
    else if (then?.type === "file" && cur?.type === "file") {
      // The permission bits count as content does: an exec bit set on a dirty file is a change.
      if ((then.mode >= 0 && then.mode !== cur.mode) || !(await sameContent(join(loc, rel), join(taskDir, "snapshot", rel)))) changed.push(rel);
    }
  }
  // Parents before children (sorted): a directory swapped for a link is dealt with before the paths under it.
  for (const rel of changed.sort()) {
    const abs = join(loc, rel);
    const unsafe = await unsafeParent(loc, rel);
    if (unsafe) {
      unrestored.push(`${rel}: ${unsafe}`);
      continue;
    }
    // Kept as found, and never read through a link: a link is kept as a link.
    const cur = await entryAt(abs);
    if (cur && cur.type !== "other") {
      await mkdir(dirname(join(qdir, rel)), { recursive: true });
      await rm(join(qdir, rel), { force: true });
      if (cur.type === "file") await copyFile(abs, join(qdir, rel)).catch(() => {});
      else await symlink(cur.target, join(qdir, rel)).catch(() => {});
    }
    const then = was(rel);
    if (then?.type === "file" || then?.type === "symlink") {
      // Whatever stands there goes first (a link is removed, not followed), then the path is made again as what it was.
      await rm(abs, { recursive: true, force: true });
      await mkdir(dirname(abs), { recursive: true });
      if (then.type === "symlink") await symlink(then.target, abs);
      else {
        await copyFile(join(taskDir, "snapshot", rel), abs);
        if (then.mode >= 0) await chmod(abs, then.mode);
      }
    } else if (then?.type === "other") {
      unrestored.push(`${rel}: it was neither a file nor a link at dispatch, and is left as found`);
    } else if (before.has(rel)) {
      await rm(abs, { recursive: true, force: true }); // deleted at dispatch: deleted again
    } else {
      // Clean at dispatch: HEAD's version if it has one, else it is new and goes.
      const restored = await git(loc, ["restore", "--staged", "--worktree", `--source=${snap.head}`, "--", rel]).then(() => true, () => false);
      if (!restored || !(await worktreeStatus(loc)).every((l) => l.slice(3) !== rel)) {
        await git(loc, ["rm", "-q", "--cached", "--ignore-unmatch", "--", rel]).catch(() => "");
        await rm(abs, { recursive: true, force: true });
      }
    }
  }
  if (changed.length) notes.push(`${changed.length} path(s) changed: ${changed.join(", ")}`);

  // The index last: the reset and the restores above left it at HEAD's for
  // the paths they touched, which is not what was staged at dispatch. The
  // files stay as restored; `read-tree` without -u rewrites the index only.
  if (snap.indexTree) {
    const after = await indexTree(loc);
    if (!("tree" in after) || after.tree !== snap.indexTree) await git(loc, ["read-tree", snap.indexTree]);
    if (indexChanged) notes.push("the index changed (what is staged); put back as it was at dispatch");
  } else if (snap.indexUnrecorded && notes.length) {
    notes.push(`the index could not be recorded at dispatch (${snap.indexUnrecorded}), so only the worktree was restored: what was staged then may be lost`);
  }

  // Said only once it is so: HEAD is read again, and must name the commit and the branch it did.
  const final = await git(loc, ["rev-parse", "--verify", "HEAD^{commit}"]).then((out) => ({ head: out.trim() }), (err: unknown) => ({ why: firstLine(err) || "git rev-parse failed" }));
  if ("why" in final) unrestored.push(`HEAD cannot be read (${final.why}); it should be ${snap.head.slice(0, 12)}`);
  else if (final.head !== snap.head) unrestored.push(`HEAD is ${final.head.slice(0, 12)}, not ${snap.head.slice(0, 12)}`);
  if (snap.onBranch !== undefined) {
    const ref = await symbolicRef(loc);
    if (ref !== snap.ref) unrestored.push(`HEAD is on ${ref ?? "no branch"}, not ${snap.ref ?? "detached"}`);
  }
  return { notes, unrestored };
}

/** `sweepWorkspaceReport` as one list: the notes, then each thing not put back, marked `NOT RESTORED`. */
export async function sweepWorkspace(o: { location: string; snapshot: WorkspaceSnapshot; taskDir: string; qdir: string }): Promise<string[]> {
  const { notes, unrestored } = await sweepWorkspaceReport(o);
  return [...notes, ...unrestored.map((u) => `NOT RESTORED: ${u}`)];
}
