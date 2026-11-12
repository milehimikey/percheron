/**
 * FileLedger — percheron's runtime state as one committed JSON file.
 *
 * Single write path, write-through on every mutation, append-only events.
 * A fresh controller resumes from this file + the provider's own ledger +
 * the evidence archive; nothing lives only in memory.
 *
 * Conditional writes: every write gets the next sequence number, and the file
 * remembers the last sequence that touched each node. A write that carries an
 * `AppendCondition` is refused when that node was touched after the position
 * the writer read. Within one process, writes are queued so two of them never
 * interleave, and the file is replaced by rename so a crash leaves the old
 * file or the new one, never half of each.
 *
 * What this does not do: lock the file between processes. Two processes that
 * both pass conditions are protected from acting on a stale read only as far
 * as their read-check-write runs do not overlap. The file ledger is the local
 * implementation; a store with an atomic conditional append is what a shared
 * deployment uses.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type {
  AppendCondition,
  Ledger,
  LedgerEvent,
  LedgerEventRecord,
  NodePipelineState,
  WriteResult,
} from "../contracts/ledger.js";

interface LedgerDoc {
  ledgerVersion: 1;
  nodes: Record<string, NodePipelineState>;
  events: LedgerEventRecord[];
  /** Count of writes so far. Absent in files written before conditional writes existed. */
  seq?: number;
  /** Last `seq` that wrote about each node. */
  nodeSeq?: Record<string, number>;
}

const EMPTY: LedgerDoc = { ledgerVersion: 1, nodes: {}, events: [] };

export class FileLedger implements Ledger {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {}

  async load(): Promise<{
    nodes: NodePipelineState[];
    events: LedgerEventRecord[];
    position: string;
  }> {
    // Behind any write already queued, so a caller always reads its own writes.
    return this.serial(async () => {
      const doc = await this.read();
      return { nodes: Object.values(doc.nodes), events: doc.events, position: String(seqOf(doc)) };
    });
  }

  setNodeState(state: NodePipelineState, condition?: AppendCondition): Promise<WriteResult> {
    return this.write(state.nodeKey, condition, (doc) => {
      doc.nodes[state.nodeKey] = state;
    });
  }

  append(event: LedgerEvent, condition?: AppendCondition): Promise<WriteResult> {
    const nodeKey = "nodeKey" in event ? event.nodeKey : undefined;
    return this.write(nodeKey, condition, (doc) => {
      doc.events.push({ at: new Date().toISOString(), event });
    });
  }

  private write(
    touches: string | undefined,
    condition: AppendCondition | undefined,
    mutate: (doc: LedgerDoc) => void,
  ): Promise<WriteResult> {
    return this.serial(async () => {
      const doc = await this.read();
      const seq = seqOf(doc);
      if (condition) {
        const after = Number(condition.after);
        const last = doc.nodeSeq?.[condition.nodeKey] ?? 0;
        if (!Number.isFinite(after) || last > after) {
          return { ok: false, conflict: true, position: String(seq) } as const;
        }
      }
      mutate(doc);
      doc.seq = seq + 1;
      if (touches !== undefined) (doc.nodeSeq ??= {})[touches] = doc.seq;
      await this.persist(doc);
      return { ok: true, position: String(doc.seq) } as const;
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async read(): Promise<LedgerDoc> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as LedgerDoc;
    } catch {
      return structuredClone(EMPTY);
    }
  }

  private async persist(doc: LedgerDoc): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(doc, null, 2));
    await rename(tmp, this.path);
  }
}

/** A file from before conditional writes has no counter; its event count is a safe floor. */
function seqOf(doc: LedgerDoc): number {
  return doc.seq ?? doc.events.length;
}
