/**
 * RemoteLedger: percheron's `Ledger` over HTTP, served by the ledger service
 * in `server/` (a DCB event store behind it). Same contract as the file
 * ledger, with one difference that matters: a conditional write is refused by
 * the store itself, atomically, so writers in different processes and on
 * different machines can share an engagement.
 */

import type { AppendCondition, FactSource, Ledger, LedgerEvent, LedgerEventRecord, NodePipelineState, WriteResult } from "../contracts/ledger.js";

/** The service's shared token, when it asks for one. Read from the environment at each call; never from a spec. */
export const LEDGER_TOKEN_ENV = "PERCHERON_LEDGER_TOKEN";
const auth = (): Record<string, string> => {
  const token = process.env[LEDGER_TOKEN_ENV];
  return token ? { authorization: `Bearer ${token}` } : {};
};

/** One retry on a dropped connection: the service may be restarting. An HTTP error is never retried. */
async function request(url: string, method: string, body?: unknown, accept: number[] = []): Promise<Response> {
  const init: RequestInit = {
    method,
    headers: { ...auth(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      res = await fetch(url, init);
    } catch (err) {
      throw new Error(`ledger: cannot reach ${url} (${(err as Error).message}); is the ledger service running?`);
    }
  }
  if (res.status === 401) throw new Error(`ledger: ${url} refused the call; set ${LEDGER_TOKEN_ENV} to the service's token`);
  if (!res.ok && !accept.includes(res.status)) {
    throw new Error(`ledger: ${method} ${url} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  return res;
}

/** Facts from outside systems, as the ledger service recorded them from signed deliveries. */
export class RemoteFacts implements FactSource {
  private readonly base: string;

  constructor(url: string) {
    this.base = `${url.replace(/\/+$/, "")}/v1/facts`;
  }

  async facts(subject: string): Promise<LedgerEventRecord[]> {
    const res = await request(`${this.base}?subject=${encodeURIComponent(subject)}`, "GET");
    return ((await res.json()) as { facts: LedgerEventRecord[] }).facts;
  }
}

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

  private call(method: string, path: string, body?: unknown, accept: number[] = []): Promise<Response> {
    return request(this.base + path, method, body, accept);
  }
}
