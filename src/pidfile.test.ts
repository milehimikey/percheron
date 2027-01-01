import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { controllerAtWork, controllerFilePath, controllerFiles, liveClaims, readPidFile, removePidFile, writeControllerFile, writePidFile } from "./pidfile.js";
import type { LedgerEventRecord } from "./contracts/ledger.js";

test("pid file: written, read back while alive, stale when the pid is dead, absent after remove", async () => {
  const dir = await mkdtemp(join(tmpdir(), "percheron-pid-"));
  const path = join(dir, "controller-x.pid");
  assert.equal(await readPidFile(path), null, "no file");
  await writePidFile(path, process.pid);
  assert.equal(await readPidFile(path), process.pid, "our own pid is alive");
  await writeFile(path, "999999999\n");
  assert.equal(await readPidFile(path), null, "a dead pid reads as no controller");
  await writeFile(path, "garbage\n");
  assert.equal(await readPidFile(path), null, "unparseable reads as no controller");
  await removePidFile(path);
  await removePidFile(path); // idempotent
  assert.equal(await readPidFile(path), null);
});

test("pid file: a first run creates the state directory it lives in", async () => {
  const dir = await mkdtemp(join(tmpdir(), "percheron-pid-"));
  const path = join(dir, "not-yet", "there", "controller-x.pid");
  await writePidFile(path, process.pid);
  assert.equal(await readPidFile(path), process.pid);
  await removePidFile(path);
});

test("controller files: one per controller; a dead one on this host is removed, one from another host is listed and left", async () => {
  const dir = await mkdtemp(join(tmpdir(), "percheron-pid-"));
  const mine = controllerFilePath(dir, "eng", "host-a", process.pid);
  await writeControllerFile(mine, "host-a", process.pid);
  const dead = controllerFilePath(dir, "eng", "host-a", 999999999);
  await writeControllerFile(dead, "host-a", 999999999);
  // Another container: pid 1 there, which is alive here too and must not be read as ours.
  const other = controllerFilePath(dir, "eng", "c0ffee", 1);
  await writeControllerFile(other, "c0ffee", 1);
  await writeControllerFile(controllerFilePath(dir, "eng-two", "host-a", process.pid), "host-a", process.pid);
  await writeFile(join(dir, "controller-eng.pid"), "1\n"); // the file ledger's file is not one of these

  const found = await controllerFiles(dir, "eng", "host-a");
  assert.deepEqual(found.map((c) => [c.host, c.pid, c.here]), [["c0ffee", 1, false], ["host-a", process.pid, true]]);
  assert.equal(await readPidFile(dead), null);
  assert.deepEqual((await controllerFiles(dir, "eng", "host-a")).length, 2, "the stale file is gone and the rest stay");
  assert.deepEqual((await controllerFiles(dir, "missing", "host-a")), []);
  assert.deepEqual((await controllerFiles(join(dir, "nowhere"), "eng", "host-a")), []);
});

test("liveClaims: the last claim on each node, while it has not lapsed or been given back", () => {
  const now = Date.parse("2026-12-14T12:00:00Z");
  const claim = (nodeKey: string, by: string, until: string): LedgerEventRecord => ({ at: "t", event: { kind: "claimed", nodeKey, by, until } });
  const events = [
    claim("a", "controller-1", "2026-12-14T12:01:00Z"),
    claim("b", "controller-1", "2026-12-14T12:01:00Z"),
    claim("c", "controller-2", "2026-12-14T12:01:00Z"),
    claim("d", "controller-3", "2026-12-14T11:59:00Z"), // lapsed
    claim("b", "controller-1", "2026-12-14T12:00:00Z"), // given back: a claim that ends now
    claim("c", "controller-4", "2026-12-14T12:00:30Z"), // taken over
  ];
  assert.deepEqual(liveClaims(events, now), [{ controller: "controller-1", nodes: ["a"] }, { controller: "controller-4", nodes: ["c"] }]);
  assert.deepEqual(liveClaims([], now), []);
});

test("controller at work: a file ledger answers from the pid file, and a stale or own pid is nobody", async () => {
  const dir = await mkdtemp(join(tmpdir(), "percheron-pid-"));
  assert.equal(await controllerAtWork(dir, "eng"), null, "no file");
  await writePidFile(join(dir, "controller-eng.pid"), process.pid);
  assert.match((await controllerAtWork(dir, "eng", { remote: false, self: 1 })) ?? "", new RegExp(`pid ${process.pid}`));
  assert.equal(await controllerAtWork(dir, "eng"), null, "this process is not another controller");
  assert.equal(await controllerAtWork(dir, "other", { remote: false, self: 1 }), null, "another engagement's controller does not count");
  await writeFile(join(dir, "controller-eng.pid"), "999999999\n");
  assert.equal(await controllerAtWork(dir, "eng", { remote: false, self: 1 }), null, "a dead pid");
});

test("controller at work: a remote ledger answers from this host's files and from claims that have not lapsed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "percheron-pid-"));
  const now = Date.parse("2026-12-01T10:00:00Z");
  const claim = (until: string): LedgerEventRecord =>
    ({ at: "2026-12-01T09:59:30Z", event: { kind: "claimed", nodeKey: "n1", by: "ctl-a", until } }) as unknown as LedgerEventRecord;
  assert.equal(await controllerAtWork(dir, "eng", { remote: true, events: [], now }), null);
  assert.match((await controllerAtWork(dir, "eng", { remote: true, events: [claim("2026-12-01T10:00:30Z")], now })) ?? "", /ctl-a: 1/);
  assert.equal(await controllerAtWork(dir, "eng", { remote: true, events: [claim("2026-12-01T09:59:59Z")], now }), null, "a lapsed claim");
  // Another container's file alone does not refuse: it cannot be checked from here.
  await writeControllerFile(controllerFilePath(dir, "eng", "c0ffee", 1), "c0ffee", 1);
  assert.equal(await controllerAtWork(dir, "eng", { remote: true, events: [], host: "host-a", now }), null);
  await writeControllerFile(controllerFilePath(dir, "eng", "host-a", process.pid), "host-a", process.pid);
  assert.match((await controllerAtWork(dir, "eng", { remote: true, events: [], host: "host-a", self: 1, now })) ?? "", /running on this host/);
});
