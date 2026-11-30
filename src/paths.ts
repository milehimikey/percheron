/**
 * Paths as a node's workspace sees them.
 *
 * A spec is read from its own directory, and the provider's config resolves
 * from there. A node's workspace is a checkout of the repository, entered at
 * its root. The two agree only when the spec sits at the repository root, so a
 * path that is handed to a check command or to an agent is rewritten here:
 * relative to the repository root when it lies inside the repository, absolute
 * when it does not.
 */

import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** The root of the git checkout `dir` is in (the nearest directory holding `.git`), or null. */
export function repoRootOf(dir: string): string | null {
  let cur = resolve(dir);
  for (;;) {
    if (existsSync(join(cur, ".git"))) return cur;
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/** `path` (resolved against `from` when relative) as a workspace entered at `root` reaches it. */
export function asWorkspacePath(path: string, from: string, root: string | null): string {
  const abs = isAbsolute(path) ? path : resolve(from, path);
  if (!root) return abs;
  const rel = relative(root, abs);
  if (rel === "") return ".";
  return rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel) ? abs : rel;
}

/**
 * A spec value that names something on disk beside the spec: it exists when
 * resolved from the spec's directory, and it is written as a path (it has a
 * separator) or is a file. A slug or a branch name is neither, and is left as
 * written.
 */
export function namesAPath(value: string, from: string): boolean {
  if (isAbsolute(value)) return false; // already means the same thing everywhere
  const abs = resolve(from, value);
  if (!existsSync(abs)) return false;
  if (value.includes("/") || value.includes(sep)) return true;
  try {
    return statSync(abs).isFile();
  } catch {
    return false;
  }
}
