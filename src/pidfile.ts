/**
 * The controller's pid file: `<stateDir>/controller-<engagement>.pid`, written
 * when `percheron run` starts driving and removed when it exits. `percheron
 * stop` reads it; `percheron status` reports it. A stale file (its pid dead)
 * is treated as absent so a crashed controller never blocks the next run.
 *
 * That file is the one-writer rule of a ledger kept in a file. With a remote
 * ledger several controllers may share an engagement, on one machine or in a
 * container each, and a pid says nothing across containers (each controller
 * is process 1 in its own). So there the ledger says who is working, through
 * the claims controllers hold, and nothing refuses a second controller. Each
 * controller still leaves a file of its own, `controller-<engagement>@<host>-<pid>.pid`,
 * holding its pid and host, only so that `percheron stop` can signal the ones
 * on its own host and name the ones that are not.
 */

import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

import type { LedgerEventRecord } from "./contracts/ledger.js";

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The live controller's pid, or null when there is none (no file, or a stale one). */
export async function readPidFile(path: string): Promise<number | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  const pid = Number(text.trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return pidAlive(pid) ? pid : null;
}

export async function writePidFile(path: string, pid: number): Promise<void> {
  // A first run has no state directory yet; nothing else creates it before this.
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${pid}\n`, "utf8");
}

export async function removePidFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    /* already gone */
  }
}

/**
 * Ask a controller to stop and wait for it to go: SIGTERM, then poll the pid
 * up to `waitMs`. Returns how it ended. The controller handles SIGTERM by
 * ending its own check commands and exiting; detached agents keep running.
 */
export async function stopPid(pid: number, waitMs = 15000): Promise<"stopped" | "still-running"> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return "stopped";
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    if (!pidAlive(pid)) return "stopped";
    await new Promise((r) => setTimeout(r, 200));
  }
  return "still-running";
}

export interface ControllerFile {
  path: string;
  pid: number;
  host: string;
  /** Written on this host, so its pid can be checked and signalled here. */
  here: boolean;
}

const safe = (text: string) => text.replace(/[^\w.-]/g, "_");

/** Where a controller on a remote ledger leaves its own file. */
export function controllerFilePath(stateDir: string, engagement: string, host = hostname(), pid = process.pid): string {
  return join(stateDir, `controller-${engagement}@${safe(host)}-${pid}.pid`);
}

export async function writeControllerFile(path: string, host = hostname(), pid = process.pid): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${pid}\n${host}\n`, "utf8");
}

/**
 * The controllers that left a file for this engagement. One written on this
 * host whose process is gone is stale: it is removed and left out. One from
 * another host (another container) cannot be checked from here and is listed
 * as it is.
 */
export async function controllerFiles(stateDir: string, engagement: string, host = hostname()): Promise<ControllerFile[]> {
  const names = await readdir(stateDir).catch(() => [] as string[]);
  const out: ControllerFile[] = [];
  for (const name of names.sort()) {
    if (!name.startsWith(`controller-${engagement}@`) || !name.endsWith(".pid")) continue;
    const path = join(stateDir, name);
    const [first, second] = (await readFile(path, "utf8").catch(() => "")).split("\n");
    const pid = Number(first?.trim());
    const from = second?.trim();
    if (!Number.isInteger(pid) || pid <= 0 || !from) continue;
    const here = from === host;
    if (here && !pidAlive(pid)) {
      await removePidFile(path);
      continue;
    }
    out.push({ path, pid, host: from, here });
  }
  return out;
}

/** Who holds which nodes now, read from the ledger: the claims that have not lapsed or been given back. */
export function liveClaims(events: readonly LedgerEventRecord[], now = Date.now()): Array<{ controller: string; nodes: string[] }> {
  const last = new Map<string, { by: string; until: string }>();
  for (const { event } of events) if (event.kind === "claimed") last.set(event.nodeKey, { by: event.by, until: event.until });
  const held = new Map<string, string[]>();
  for (const [node, claim] of last) {
    if (Date.parse(claim.until) <= now) continue;
    held.set(claim.by, [...(held.get(claim.by) ?? []), node]);
  }
  return [...held.entries()].map(([controller, nodes]) => ({ controller, nodes: nodes.sort() })).sort((a, b) => a.controller.localeCompare(b.controller));
}

/**
 * Whether a controller is at work on this engagement, said in words, or null
 * when none is. The commands that change a node from outside a run (`accept`,
 * `reject`, `reopen`, `retry`, `rule`, the standing rules) ask this first and
 * refuse: a ledger in a file is read, changed and written back whole by each
 * process, so a command given during a run can be written over by the
 * controller's next write.
 *
 * With a ledger in a file the pid file answers. With a remote ledger it is a
 * controller's file on this host, or a claim on the ledger that has not
 * lapsed, which holds across machines. A file from another host cannot be
 * checked from here and does not refuse on its own: a container that is gone
 * would otherwise refuse for good.
 */
export async function controllerAtWork(
  stateDir: string,
  engagement: string,
  opts: { remote: boolean; events?: readonly LedgerEventRecord[]; host?: string; self?: number; now?: number } = { remote: false },
): Promise<string | null> {
  const self = opts.self ?? process.pid;
  if (!opts.remote) {
    const pid = await readPidFile(join(stateDir, `controller-${engagement}.pid`));
    return pid === null || pid === self ? null : `a controller running (pid ${pid})`;
  }
  const here = (await controllerFiles(stateDir, engagement, opts.host)).filter((c) => c.here && c.pid !== self);
  if (here.length) return `${here.length} controller(s) running on this host (pid ${here.map((c) => c.pid).join(", ")})`;
  const holding = liveClaims(opts.events ?? [], opts.now);
  if (holding.length) return `${holding.length} controller(s) holding nodes (${holding.map((h) => `${h.controller}: ${h.nodes.length}`).join(", ")})`;
  return null;
}
