/**
 * RemoteLedger: percheron's `Ledger` over HTTP, served by the ledger service
 * in `server/` (a DCB event store behind it). Same contract as the file
 * ledger, with one difference that matters: a conditional write is refused by
 * the store itself, atomically, so writers in different processes and on
 * different machines can share an engagement.
 */

import type { AppendCondition, Ledger, LedgerEvent, LedgerEventRecord, NodePipelineState, WriteResult } from "../contracts/ledger.js";

export class RemoteLedger implements Ledger {
  private readonly base: string;

  constructor(url: string, engagement: string) {
    this.base = `${url.replace(/\/+$/, "")}/v1/engagements/${encodeURIComponent(engagement)}`;
  }

  async load(): Promise<{ nodes: NodePipelineState[]; events: LedgerEventRecord[]; position: string }> {
    const res = await this.call("GET", "");
    return (await res.json()) as { nodes: NodePipelineState[]; events: LedgerEventRecord[]; position: string };
  }

  async setNodeState(state: NodePipelineState, condition?: AppendCondition): Promise<WriteResult> {
    return this.write("PUT", `/nodes/${encodeURIComponent(state.nodeKey)}`, { state, ...(condition ? { condition } : {}) });
  }

  async append(event: LedgerEvent, condition?: AppendCondition): Promise<WriteResult> {
    return this.write("POST", "/events", { event, ...(condition ? { condition } : {}) });
  }

  private async write(method: string, path: string, body: unknown): Promise<WriteResult> {
    const res = await this.call(method, path, body, [409]);
    const out = (await res.json()) as { ok: boolean; position: string };
    return out.ok ? { ok: true, position: out.position } : { ok: false, conflict: true, position: out.position };
  }

  /** One retry on a dropped connection: the service may be restarting. An HTTP error is never retried. */
  private async call(method: string, path: string, body?: unknown, accept: number[] = []): Promise<Response> {
    const init: RequestInit = {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    };
    let res: Response;
    try {
      res = await fetch(this.base + path, init);
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        res = await fetch(this.base + path, init);
      } catch (err) {
        throw new Error(`ledger: cannot reach ${this.base} (${(err as Error).message}); is the ledger service running?`);
      }
    }
    if (!res.ok && !accept.includes(res.status)) {
      throw new Error(`ledger: ${method} ${this.base + path} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    return res;
  }
}
