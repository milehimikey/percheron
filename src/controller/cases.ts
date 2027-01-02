/**
 * A dispatch, written down so it can be looked at again and run again (see `replay.ts`).
 *
 * The ledger says a task was dispatched: who ran, in which round, with which
 * decisions. It does not say what the agent was actually given. A case is
 * that: the contract as it read at the time, the briefs by content hash, the
 * facts (the feedback of earlier rounds among them), the limits, and where
 * the workspace stood, down to its uncommitted changes.
 *
 * A case is evidence. It is written beside the node's other evidence and the
 * `dispatched` event names it with its hash. Nothing reads a case to decide
 * anything, and a case that cannot be written holds up no dispatch.
 *
 * What a case does not hold: the content of untracked files (their names
 * only), the content of briefs (their hashes, so a changed brief is seen),
 * and anything outside the workspace the agent could reach.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

import type { Adapter, TaskRequest, WorkspaceRef } from "../contracts/adapter.js";
import type { LedgerEventRecord } from "../contracts/ledger.js";

export const CASE_VERSION = "0.1";

/** A patch larger than this is left out and its size recorded: a case is a record, not a backup. */
const MAX_PATCH_BYTES = 1024 * 1024;

export interface DispatchCase {
  caseVersion: string;
  engagement: string;
  node: string;
  step: string;
  /** The run this case is the input of: the id on the `dispatched` event and in `madeBy.run`. */
  run: string;
  at: string;
  role: string;
  model?: string;
  readOnly: boolean;
  produces: string[];
  limits?: TaskRequest["limits"];
  blindTo?: string[];
  /** The role contract as it read at dispatch. `content` is null when the file could not be read. */
  contract: { ref: string; sha256: string | null; content: string | null };
  context: {
    title?: string;
    /** Each brief by the hash of its content at dispatch; null when it could not be read. */
    briefs: Array<{ ref: string; sha256: string | null }>;
    facts: Record<string, string>;
  };
  /** The decisions handed over, by id and version. */
  inputs?: TaskRequest["inputs"];
  workspace: {
    branch?: string;
    base?: string;
    baseRevision?: string;
    /**
     * Where the node's workspace was, as the adapter names it (a path, for a
     * worktree). A replay reads it to keep that path from its own agent, and
     * never works there. Absent in a case written before it was recorded.
     */
    location?: string;
    /** The commit the workspace stood at. Null when git could not say. */
    head: string | null;
    dirty: boolean;
    /** Uncommitted changes to tracked files, as `git diff HEAD --binary`. Present only when dirty and small enough. */
    patch?: string;
    /** Set in place of `patch` when it was too large to keep. */
    patchBytes?: number;
    /** Untracked files, by name. Their content is not kept. */
    untracked: string[];
  };
}

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

/**
 * A file's content as the dispatch would have found it. An absolute path is
 * the controller's own (the contract, the engagement's goal-spec); anything
 * else is read where the agent reads it, in the workspace.
 */
export async function readAt(adapter: Adapter, ws: WorkspaceRef, ref: string): Promise<string | null> {
  if (isAbsolute(ref)) {
    const own = await readFile(ref, "utf8").catch(() => null);
    if (own !== null) return own;
  }
  const res = await adapter.exec(ws, ["cat", "--", ref]).catch(() => null);
  return res && res.exitCode === 0 ? res.stdout : null;
}

async function git(adapter: Adapter, ws: WorkspaceRef, args: string[]): Promise<string | null> {
  const res = await adapter.exec(ws, ["git", ...args]).catch(() => null);
  return res && res.exitCode === 0 ? res.stdout : null;
}

export async function buildCase(
  adapter: Adapter,
  ws: WorkspaceRef,
  request: TaskRequest,
  about: { engagement: string; node: string; step: string; run: string; refs: Record<string, string | undefined> },
): Promise<DispatchCase> {
  const contract = await readAt(adapter, ws, request.contractRef);
  const briefs: DispatchCase["context"]["briefs"] = [];
  for (const ref of request.context.briefRefs) {
    const content = await readAt(adapter, ws, ref);
    briefs.push({ ref, sha256: content === null ? null : sha256(content) });
  }
  const head = (await git(adapter, ws, ["rev-parse", "HEAD"]))?.trim() || null;
  const status = await git(adapter, ws, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  const entries = (status ?? "").split("\0").filter(Boolean);
  const untracked = entries.filter((e) => e.startsWith("?? ")).map((e) => e.slice(3));
  const tracked = entries.some((e) => !e.startsWith("?? "));
  const patch = tracked ? await git(adapter, ws, ["diff", "HEAD", "--binary"]) : null;
  const patchBytes = patch === null ? 0 : Buffer.byteLength(patch);
  return {
    caseVersion: CASE_VERSION,
    engagement: about.engagement,
    node: about.node,
    step: about.step,
    run: about.run,
    at: new Date().toISOString(),
    role: request.role,
    ...(request.model ? { model: request.model } : {}),
    readOnly: !!request.readOnly,
    produces: [...request.produces],
    ...(request.limits ? { limits: request.limits } : {}),
    ...(request.blindTo?.length ? { blindTo: request.blindTo } : {}),
    contract: { ref: request.contractRef, sha256: contract === null ? null : sha256(contract), content: contract },
    context: {
      ...(request.context.title ? { title: request.context.title } : {}),
      briefs,
      facts: { ...request.context.facts },
    },
    ...(request.inputs ? { inputs: request.inputs } : {}),
    workspace: {
      ...(about.refs["branch"] ? { branch: about.refs["branch"] } : {}),
      ...(about.refs["base"] ? { base: about.refs["base"] } : {}),
      ...(about.refs["baseRevision"] ? { baseRevision: about.refs["baseRevision"] } : {}),
      ...(ws.location ? { location: ws.location } : {}),
      head,
      dirty: entries.length > 0,
      ...(patch && patchBytes <= MAX_PATCH_BYTES ? { patch } : {}),
      ...(patch && patchBytes > MAX_PATCH_BYTES ? { patchBytes } : {}),
      untracked,
    },
  };
}

/** The case as it is filed, and the hash the `dispatched` event carries for it. */
export function serializeCase(c: DispatchCase): { text: string; sha256: string } {
  const text = JSON.stringify(c, null, 2) + "\n";
  return { text, sha256: sha256(text) };
}

export interface FiledCase {
  node: string;
  step: string;
  at: string;
  role?: string;
  model?: string;
  round?: number;
  generation?: number;
  ref: string;
  sha256: string;
  /** The node escalated at some point after this dispatch: the dispatches a regression suite is made of. */
  escalatedLater: boolean;
}

/** Every case the ledger names, oldest first. */
export function filedCases(events: readonly LedgerEventRecord[]): FiledCase[] {
  const out: FiledCase[] = [];
  for (const { at, event } of events) {
    if (event.kind === "escalated") {
      for (const c of out) if (c.node === event.nodeKey) c.escalatedLater = true;
      continue;
    }
    if (event.kind !== "dispatched" || !event.case) continue;
    out.push({
      node: event.nodeKey,
      step: event.stepId,
      at,
      ...(event.role ? { role: event.role } : {}),
      ...(event.model ? { model: event.model } : {}),
      ...(event.round !== undefined ? { round: event.round } : {}),
      ...(event.generation !== undefined ? { generation: event.generation } : {}),
      ref: event.case.ref,
      sha256: event.case.sha256,
      escalatedLater: false,
    });
  }
  return out;
}
