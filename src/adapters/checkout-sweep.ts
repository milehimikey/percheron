/**
 * The main-checkout sweep, shared by every adapter that runs agents on this
 * machine: snapshot `git status` of the checkout worktrees are cut from at
 * dispatch, and at collect quarantine anything new, restore the checkout,
 * and name the violation. This is what makes workspace confinement a
 * guarantee: it catches what no tool rule can (a Node script, a gradle task,
 * `git -C ..`).
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appendFile, copyFile, lstat, mkdir, readlink, rename, rm, symlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import { realDirUnder } from "./workspace-sweep.js";

const execFileAsync = promisify(execFile);

/** A file name is a name: git never reads one as a pattern or as pathspec magic. */
const GIT_ENV = { ...process.env, GIT_LITERAL_PATHSPECS: "1" };

/** Something stands at `p`, a dangling link included. */
async function exists(p: string): Promise<boolean> {
  return (await lstat(p).catch(() => null)) !== null;
}

/** Keep what stands at `abs` as `dest`, never reading through a link: a link is kept as a link. */
async function keep(abs: string, dest: string): Promise<void> {
  const st = await lstat(abs).catch(() => null);
  if (!st) return;
  await rm(dest, { force: true });
  if (st.isSymbolicLink()) await symlink(await readlink(abs), dest).catch(() => {});
  else if (st.isFile()) await copyFile(abs, dest).catch(() => {});
}

/**
 * `XY path` lines of the checkout at `repoRoot`, the adapter's state dir excluded, sorted.
 * `own` names paths the harness itself writes there, relative to the checkout; they and
 * their `.tmp` siblings are left out too.
 */
export async function checkoutStatus(repoRoot: string, stateDir: string, own: string[] = []): Promise<string[]> {
  const { stdout } = await execFileAsync(
    "git",
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
    { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024, env: GIT_ENV },
  );
  const stateRel = relative(repoRoot, stateDir);
  const insideRepo = stateRel && !stateRel.startsWith("..");
  return stdout
    .split("\0")
    .filter((l) => l.length > 3)
    .filter((l) => !(insideRepo && (l.slice(3) === stateRel || l.slice(3).startsWith(stateRel + "/"))))
    .filter((l) => !own.some((o) => l.slice(3) === o || l.slice(3) === `${o}.tmp`))
    .sort();
}

/**
 * Compare the checkout against the dispatch snapshot; quarantine and restore
 * anything new under `<stateDir>/quarantine/<taskId>/`. Returns the
 * violation, or nothing. `concurrent` names other tasks live at the same
 * time, asked only when there is an escape to attribute.
 */
export async function sweepCheckout(o: {
  repoRoot: string;
  stateDir: string;
  snapshot: string[];
  taskId: string;
  workspace: string;
  concurrent: () => Promise<string[]>;
  /** Paths the harness itself writes in the checkout, relative to it. */
  own?: string[];
  /** A file the escaped paths are appended to before any is moved, for a caller that may die before recording the result. */
  journal?: string;
}): Promise<string[]> {
  const before = new Set(o.snapshot.map((l) => l.slice(3)));
  const escaped = (await checkoutStatus(o.repoRoot, o.stateDir, o.own)).filter((l) => !before.has(l.slice(3)));
  if (!escaped.length) return [];

  const qdir = join(o.stateDir, "quarantine", o.taskId);
  if (o.journal) {
    await mkdir(dirname(o.journal), { recursive: true });
    await appendFile(o.journal, `${escaped.length} path(s) written to the main checkout: ${escaped.map((l) => l.slice(3)).join(", ")}\n`);
  }
  const rels: string[] = [];
  for (const line of escaped) {
    const code = line.slice(0, 2);
    const rel = line.slice(3);
    const abs = join(o.repoRoot, rel);
    const dest = join(qdir, rel);
    // Real directories only: a link planted where the quarantine will be is removed, not written through.
    await realDirUnder(o.stateDir, dirname(dest));
    if (code === "??") {
      await rename(abs, dest).catch(async () => {
        await keep(abs, dest);
        await rm(abs, { force: true });
      });
    } else {
      // Tracked path touched (modified / staged / deleted): keep the stray
      // content as evidence, then put HEAD back.
      await keep(abs, dest);
      await execFileAsync("git", ["restore", "--staged", "--worktree", "--source=HEAD", "--", rel], {
        cwd: o.repoRoot,
        env: GIT_ENV,
      }).catch(() => {});
      // A staged-new file becomes untracked after restore; remove it too.
      const still = (await checkoutStatus(o.repoRoot, o.stateDir, o.own)).some((l) => l.slice(3) === rel);
      if (still && (await exists(abs))) await rm(abs, { force: true });
    }
    rels.push(rel);
  }

  const concurrent = await o.concurrent();
  const attribution = concurrent.length
    ? ` (tasks ${concurrent.join(", ")} were live at the same time; the escape is attributed to the first task collected)`
    : "";
  return [
    `workspace-escape: ${rels.length} path(s) written to the main checkout ${o.repoRoot} instead of the workspace ${o.workspace}; quarantined to ${qdir}, checkout restored: ${rels.join(", ")}${attribution}. ` +
      `If you did not write them, a person did while this task ran: they are intact in the quarantine directory, and can be moved back once no task is running`,
  ];
}
