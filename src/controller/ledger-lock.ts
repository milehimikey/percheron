/**
 * The lock on a ledger kept in a file: `<ledger>.lock`, beside it.
 *
 * A ledger in a file has one writing process at a time. The controller reads
 * a node, works on it and writes it back, and a second process that changes
 * the node in between is written over. So whoever writes takes this lock
 * first and keeps it until the process ends: `percheron run` for as long as
 * it runs, a command such as `accept` for the moment it takes. Reading needs
 * no lock; the ledger is replaced by rename and a reader sees the old file or
 * the new one.
 *
 * Taking it is one step, not a look and then a write. The holder's record is
 * written to a file of its own and linked to the lock's name, and a link to a
 * name that exists fails. Two processes that try at once cannot both succeed.
 *
 * A lock whose process is gone is stale and is taken over. Only the holder of
 * a second, short lock (`<ledger>.lock.break`) may remove a stale lock, and it
 * looks again once it holds that: so a lock that was taken over a moment ago
 * is never removed by someone who read the old one. The break lock itself is
 * never taken over. One left by a process that died while it held it (a few
 * file operations long) is reported, and a person deletes it.
 *
 * What it cannot tell:
 *  - A lock from another host cannot be checked from here and is taken as
 *    held. If that host or container is gone, the file is deleted by hand.
 *  - A process id that was given to another program after the holder died
 *    reads as a live holder. The same is true of the pid file.
 *  - Two containers with the same hostname that share the directory look like
 *    one host to each other. A shared deployment uses the remote ledger.
 */

import { unlinkSync, readFileSync } from "node:fs";
import { link, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";

export interface LockHolder {
  pid: number;
  host: string;
  /** What the holder is doing, in the command's own word: `run`, `accept`. */
  what: string;
  since: string;
}

export type LockResult =
  | { ok: true }
  /** `stuck`: a break lock left by a process that died while clearing a stale lock; it is deleted by hand. */
  | { ok: false; holder: LockHolder | null; path: string; stuck?: string };

/** A write was refused because another process holds the ledger. */
export class LedgerHeldError extends Error {
  constructor(readonly holder: LockHolder | null, readonly lockPath: string, readonly stuck?: string) {
    super(heldMessage(holder, lockPath, stuck));
    this.name = "LedgerHeldError";
  }
}

/** Who holds the ledger, in words. */
export function heldBy(holder: LockHolder | null): string {
  if (!holder) return "another process is taking or clearing its lock";
  const where = holder.host === hostname() ? `pid ${holder.pid}` : `pid ${holder.pid} on host ${holder.host}`;
  return holder.what === "run" ? `a controller is running (${where})` : `\`${holder.what}\` is at work on it (${where})`;
}

export function heldMessage(holder: LockHolder | null, path: string, stuck?: string): string {
  if (stuck) return `the ledger's lock was left half cleared by a process that is gone; delete ${stuck} and run this again`;
  const away = holder && holder.host !== hostname() ? `; if that host is gone, delete ${path}` : "";
  return `the ledger is held: ${heldBy(holder)}${away}`;
}

/** Locks this process holds, by path, with how many took each. */
const held = new Map<string, number>();
let exitHook = false;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process is there and belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parse(text: string): LockHolder | null {
  try {
    const h = JSON.parse(text) as Partial<LockHolder>;
    if (typeof h.pid === "number" && Number.isInteger(h.pid) && h.pid > 0 && typeof h.host === "string" && h.host) {
      return { pid: h.pid, host: h.host, what: typeof h.what === "string" ? h.what : "a write", since: typeof h.since === "string" ? h.since : "" };
    }
  } catch {
    /* not a holder's record */
  }
  return null;
}

/** The record in a lock file: the holder, `unreadable` for a file that is there and is not a record, `absent` for none. */
async function readLock(path: string): Promise<LockHolder | "unreadable" | "absent"> {
  try {
    return parse(await readFile(path, "utf8")) ?? "unreadable";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
  }
}

/** Create `path` holding `record`, or fail when it exists. One step: the record is whole before the name is there. */
async function create(path: string, record: LockHolder, self: { pid: number }): Promise<boolean> {
  const tmp = `${path}.${self.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(tmp, JSON.stringify(record) + "\n", "utf8");
  try {
    await link(tmp, path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    // A filesystem with no hard links: an exclusive create is the next best, and a reader may briefly find the file empty.
    if (code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS" || code === "EOPNOTSUPP") {
      try {
        await writeFile(path, JSON.stringify(record) + "\n", { encoding: "utf8", flag: "wx" });
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw e;
      }
    }
    throw err;
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

const stale = (h: LockHolder, host: string): boolean => h.host === host && !pidAlive(h.pid);

/**
 * Remove a stale lock. Only the holder of the break lock removes one, and it
 * reads the lock again first. `gone`: try to take the lock again. `wait`:
 * someone else is at it. `stuck`: the break lock's own holder is dead.
 */
async function breakStale(path: string, me: LockHolder, unreadableAfterMs: number): Promise<"gone" | "wait" | { stuck: string }> {
  const guard = `${path}.break`;
  if (!(await create(guard, me, me))) {
    const g = await readLock(guard);
    return g !== "absent" && g !== "unreadable" && stale(g, me.host) ? { stuck: guard } : "wait";
  }
  try {
    const now = await readLock(path);
    if (now === "absent") return "gone";
    if (now === "unreadable") {
      // Not a record and not being written (a record is whole before its name exists): left by something else. Old enough, it goes.
      const age = Date.now() - (await stat(path).then((s) => s.mtimeMs, () => Date.now()));
      if (age < unreadableAfterMs) return "wait";
    } else if (!stale(now, me.host)) {
      return "gone"; // taken over by someone else since we looked; the next try reads the new holder
    }
    await unlink(path).catch(() => undefined);
    return "gone";
  } finally {
    await unlink(guard).catch(() => undefined);
  }
}

/**
 * Take the lock at `path` for this process, or say who holds it. Taking it
 * again in the same process adds to the count and succeeds. It is kept until
 * `releaseLock` brings the count to nothing, or the process ends.
 */
export async function acquireLock(
  path: string,
  what: string,
  opts: { pid?: number; host?: string; unreadableAfterMs?: number } = {},
): Promise<LockResult> {
  const pid = opts.pid ?? process.pid;
  const host = opts.host ?? hostname();
  const ours = pid === process.pid && host === hostname();
  if (ours && held.has(path)) {
    held.set(path, (held.get(path) ?? 0) + 1);
    return { ok: true };
  }
  const me: LockHolder = { pid, host, what, since: new Date().toISOString() };
  let last: LockHolder | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await create(path, me, me)) {
      if (ours) {
        held.set(path, 1);
        if (!exitHook) {
          exitHook = true;
          process.on("exit", releaseAllSync);
        }
      }
      return { ok: true };
    }
    const there = await readLock(path);
    if (there === "absent") continue; // released between our try and our look
    if (there !== "unreadable") {
      last = there;
      if (!stale(there, host)) return { ok: false, holder: there, path };
    }
    const broke = await breakStale(path, me, opts.unreadableAfterMs ?? 10_000);
    if (typeof broke === "object") return { ok: false, holder: last, path, stuck: broke.stuck };
    // Someone else is clearing it, or it is not ours to clear yet: give them a moment.
    if (broke === "wait") await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
  }
  const there = await readLock(path);
  return { ok: false, holder: there === "absent" || there === "unreadable" ? (there === "unreadable" ? null : last) : there, path };
}

/** Give the lock back. The file is removed only when it is still this process's record. */
export async function releaseLock(path: string): Promise<void> {
  const n = held.get(path);
  if (n === undefined) return;
  if (n > 1) {
    held.set(path, n - 1);
    return;
  }
  held.delete(path);
  const there = await readLock(path);
  if (there !== "absent" && there !== "unreadable" && there.pid === process.pid && there.host === hostname()) {
    await unlink(path).catch(() => undefined);
  }
}

/** Whether this process holds the lock at `path`. */
export function holdsLock(path: string): boolean {
  return held.has(path);
}

/** Who holds the lock at `path`, or null when nobody does (no file, or a stale one). Reads only. */
export async function lockHolder(path: string): Promise<LockHolder | null> {
  const there = await readLock(path);
  if (there === "absent" || there === "unreadable") return null;
  return stale(there, hostname()) ? null : there;
}

/** Give back every lock this process holds: the end of a command. */
export async function releaseAllLocks(): Promise<void> {
  releaseAllSync();
}

function releaseAllSync(): void {
  for (const path of held.keys()) {
    try {
      const there = parse(readFileSync(path, "utf8"));
      if (there && there.pid === process.pid && there.host === hostname()) unlinkSync(path);
    } catch {
      /* gone already */
    }
  }
  held.clear();
}
