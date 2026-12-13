/**
 * Which tests have been shown to be flaky, from the ledger.
 *
 * A `flaked` event is the controller's own observation: a check command
 * failed on tests outside the node's diff, ran again with nothing changed,
 * and passed. That is evidence, not a guess from a failure message, and it is
 * the only thing counted here. A test that fails twice running is not in this
 * list, whatever it looks like.
 */

import type { LedgerEventRecord } from "../contracts/ledger.js";

export interface FlakyTest {
  test: string;
  /** How many times it failed and then passed unchanged. */
  times: number;
  /** The nodes whose checks it interrupted, in order of first sight. */
  nodes: string[];
  lastAt: string;
  /** Where the latest failed attempt's output was filed, when it was. */
  evidence?: string;
}

/** Most often first; ties by name, so the list is the same every time. */
export function flakyTests(events: readonly LedgerEventRecord[]): FlakyTest[] {
  const byTest = new Map<string, FlakyTest>();
  for (const { at, event } of events) {
    if (event.kind !== "flaked") continue;
    for (const test of event.tests) {
      const seen = byTest.get(test) ?? { test, times: 0, nodes: [], lastAt: at };
      seen.times++;
      if (!seen.nodes.includes(event.nodeKey)) seen.nodes.push(event.nodeKey);
      seen.lastAt = at;
      if (event.evidence) seen.evidence = event.evidence;
      byTest.set(test, seen);
    }
  }
  return [...byTest.values()].sort((a, b) => b.times - a.times || a.test.localeCompare(b.test));
}
