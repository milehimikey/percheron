/**
 * Asking the graph. The ledger service keeps a graph of what its event store
 * holds and answers a fixed set of named questions about it; this is the
 * client. The graph is advice: it is built from the ledger and may be behind
 * it, so an answer carries how far the projection had read, and nothing here
 * decides what a run does.
 */

import { LEDGER_TOKEN_ENV } from "./controller/remote-ledger.js";

export interface GraphQuestion {
  name: string;
  about: string;
  needs: string[];
}

export interface GraphAnswer {
  question: string;
  about: string;
  rows: Array<Record<string, unknown>>;
  /** The last event the graph had applied, and the last one the store held, when the question was answered. */
  position: number | null;
  head: number | null;
}

async function get(url: string): Promise<unknown> {
  const token = process.env[LEDGER_TOKEN_ENV];
  let res: Response;
  try {
    res = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  } catch (err) {
    throw new Error(`graph: cannot reach ${url} (${(err as Error).message}); is the ledger service running?`);
  }
  if (res.status === 401) throw new Error(`graph: the ledger service refused the call; set ${LEDGER_TOKEN_ENV} to its token`);
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(`graph: ${body.error ?? `the ledger service answered ${res.status}`}`);
  return body;
}

export async function graphQuestions(ledgerUrl: string): Promise<GraphQuestion[]> {
  return ((await get(`${ledgerUrl.replace(/\/+$/, "")}/v1/graph/ask`)) as { questions: GraphQuestion[] }).questions;
}

export async function graphAsk(ledgerUrl: string, engagement: string, question: string, values: Record<string, string> = {}): Promise<GraphAnswer> {
  const query = new URLSearchParams({ engagement, ...values });
  return (await get(`${ledgerUrl.replace(/\/+$/, "")}/v1/graph/ask/${encodeURIComponent(question)}?${query}`)) as GraphAnswer;
}

/** Rows as a plain table: one line per row, columns in the order the answer gave them, long text cut to fit a terminal. */
export function formatRows(rows: Array<Record<string, unknown>>, maxCell = 100): string {
  if (!rows.length) return "(nothing)\n";
  const columns = Object.keys(rows[0]!);
  const cell = (v: unknown): string => {
    const text = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > maxCell ? `${flat.slice(0, maxCell - 1)}…` : flat;
  };
  const table = [columns, ...rows.map((r) => columns.map((c) => cell(r[c])))];
  const widths = columns.map((_, i) => Math.max(...table.map((line) => line[i]!.length)));
  return table.map((line) => line.map((text, i) => (i === line.length - 1 ? text : text.padEnd(widths[i]!))).join("  ").trimEnd()).join("\n") + "\n";
}
