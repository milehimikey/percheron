import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { FileLedger } from "./file-ledger.js";
import { acquireLock, LedgerHeldError, lockHolder, releaseLock } from "./ledger-lock.js";

const run = promisify(execFile);
const lockModule = fileURLToPath(new URL("./ledger-lock.js", import.meta.url));
const ledgerModule = fileURLToPath(new URL("./file-ledger.js", import.meta.url));
const DEAD = 999999999;

const record = (pid: number, host = hostname(), what = "run") => JSON.stringify({ pid, host, what, since: "2026-12-01T10:00:00.000Z" }) + "\n";

test("lock: taken, counted within the process, and gone when the last holder gives it back", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "percheron-lock-")), "ledger-x.json.lock");
  assert.deepEqual(await acquireLock(path, "accept"), { ok: true });
  assert.equal((await lockHolder(path))?.what, "accept");
  assert.deepEqual(await acquireLock(path, "again"), { ok: true }, "the same process takes it again");
  await releaseLock(path);
  assert.equal((await lockHolder(path))?.pid, process.pid, "one holder in this process is left");
  await releaseLock(path);
  assert.equal(await lockHolder(path), null);
  assert.deepEqual((await readdir(join(path, ".."))).filter((n) => n.includes("lock")), [], "no lock, break lock or temporary file is left");
});

test("lock: a live holder refuses and is named; a dead one on this host is taken over", async () => {
  const dir = await mkdtemp(join(tmpdir(), "percheron-lock-"));
  const live = join(dir, "a.lock");
  await writeFile(live, record(process.ppid, hostname(), "run"));
  const res = await acquireLock(live, "accept");
  assert.equal(res.ok, false);
  assert.equal(!res.ok && res.holder?.pid, process.ppid);
  assert.equal(await readFile(live, "utf8"), record(process.ppid), "the holder's lock is left as it was");

  const dead = join(dir, "b.lock");
  await writeFile(dead, record(DEAD));
  assert.deepEqual(await acquireLock(dead, "accept"), { ok: true });
  assert.equal((await lockHolder(dead))?.pid, process.pid);
  await releaseLock(dead);
});

test("lock: one from another host cannot be checked and is taken as held, whatever its pid", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "percheron-lock-")), "a.lock");
  await writeFile(path, record(DEAD, "some-other-host"));
  const res = await acquireLock(path, "accept");
  assert.equal(res.ok, false);
  assert.match(new LedgerHeldError(!res.ok ? res.holder : null, path).message, /on host some-other-host.*delete/);
});

test("lock: a file that is no record is left while it is new and cleared once it is old", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "percheron-lock-")), "a.lock");
  await writeFile(path, "");
  const res = await acquireLock(path, "accept");
  assert.equal(res.ok, false, "it may be a holder in the middle of writing");
  assert.deepEqual(await acquireLock(path, "accept", { unreadableAfterMs: 0 }), { ok: true });
  await releaseLock(path);
});

test("lock: a break lock left by a dead process is never taken over; it is reported for a person to delete", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "percheron-lock-")), "a.lock");
  await writeFile(path, record(DEAD));
  await writeFile(`${path}.break`, record(DEAD));
  const res = await acquireLock(path, "accept");
  assert.equal(res.ok, false);
  assert.equal(!res.ok && res.stuck, `${path}.break`);
  assert.equal(await readFile(path, "utf8"), record(DEAD), "the stale lock is untouched");
});

/**
 * A child process that takes the lock and, if it gets it, writes `in` and
 * `out` to a log around the time it holds it.
 */
const contender = (path: string, holdMs: number, log = `${path}.log`) => `
  import { appendFileSync } from "node:fs";
  import { acquireLock, releaseLock } from ${JSON.stringify(lockModule)};
  const res = await acquireLock(${JSON.stringify(path)}, "contender");
  if (res.ok) {
    appendFileSync(${JSON.stringify(log)}, "in\\n");
    await new Promise((r) => setTimeout(r, ${holdMs}));
    appendFileSync(${JSON.stringify(log)}, "out\\n");
    await releaseLock(${JSON.stringify(path)});
  }
  process.stdout.write(res.ok ? "won" : "refused");
`;

test("lock: of many processes that try at once, over a stale lock, no two ever hold it together", async () => {
  for (let round = 0; round < 3; round++) {
    const path = join(await mkdtemp(join(tmpdir(), "percheron-lock-")), "a.lock");
    await writeFile(path, record(DEAD)); // every contender has to clear this first: the hard case
    const out = await Promise.all(Array.from({ length: 8 }, () => run(process.execPath, ["--input-type=module", "-e", contender(path, 300)])));
    const won = out.filter((o) => o.stdout === "won").length;
    assert.ok(won >= 1, `round ${round}: somebody takes it`);
    // A slow machine may let a late starter in after the first has finished; what must never happen is two `in` in a row.
    const log = (await readFile(`${path}.log`, "utf8")).trim().split("\n");
    assert.deepEqual(log, Array.from({ length: won * 2 }, (_, i) => (i % 2 ? "out" : "in")), `round ${round}`);
    assert.equal(await lockHolder(path), null, "given back");
  }
});

test("lock: a process that is killed leaves a lock the next one takes over", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "percheron-lock-")), "a.lock");
  const child = spawn(process.execPath, ["--input-type=module", "-e", contender(path, 60_000)], { stdio: "ignore" });
  for (let i = 0; i < 100 && (await lockHolder(path)) === null; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal((await lockHolder(path))?.pid, child.pid);
  assert.equal((await acquireLock(path, "accept")).ok, false, "held while the child lives");
  child.kill("SIGKILL");
  await new Promise((r) => child.once("exit", r));
  assert.deepEqual(await acquireLock(path, "accept"), { ok: true });
  await releaseLock(path);
});

test("file ledger: a write while another process holds the ledger throws and changes nothing; reading still works", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "percheron-lock-")), "ledger-x.json");
  const mine = new FileLedger(file);
  await mine.append({ kind: "escalated", nodeKey: "a", summary: "first" });
  const writer = `
    import { FileLedger } from ${JSON.stringify(ledgerModule)};
    const l = new FileLedger(${JSON.stringify(file)});
    const held = await l.hold("accept");
    let wrote = "no";
    try { await l.append({ kind: "escalated", nodeKey: "a", summary: "second" }); wrote = "yes"; } catch (e) { wrote = e.name; }
    const seen = (await l.load()).events.length;
    process.stdout.write(JSON.stringify({ held: held.ok, what: held.ok ? null : held.holder.what, wrote, seen }));
  `;
  const other = JSON.parse((await run(process.execPath, ["--input-type=module", "-e", writer])).stdout);
  assert.deepEqual(other, { held: false, what: "a ledger write", wrote: "LedgerHeldError", seen: 1 });
  assert.equal((await mine.load()).events.length, 1);

  await mine.release();
  const after = JSON.parse((await run(process.execPath, ["--input-type=module", "-e", writer])).stdout);
  assert.deepEqual(after, { held: true, what: null, wrote: "yes", seen: 2 }, "free once the first process gives it back");
  // The child is gone and its lock with it: this process writes again.
  assert.equal((await mine.append({ kind: "escalated", nodeKey: "a", summary: "third" })).ok, true);
  await mine.release();
});

test("file ledger: two ledger objects in one process share the lock, and it lasts until both give it back", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "percheron-lock-")), "ledger-x.json");
  const a = new FileLedger(file);
  const b = new FileLedger(file);
  await a.append({ kind: "escalated", nodeKey: "a", summary: "one" });
  await b.append({ kind: "escalated", nodeKey: "a", summary: "two" });
  await a.release();
  assert.equal((await lockHolder(a.lockPath))?.pid, process.pid);
  await b.release();
  assert.equal(await lockHolder(a.lockPath), null);
  assert.equal((await a.load()).events.length, 2);
});
