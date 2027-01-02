/**
 * What a decision stands on, watched.
 *
 * A decision cites its basis: the line of a document that favoured the choice.
 * The decision is sound for as long as that line says what it said. When the
 * controller records a decision it pins each `path:line` citation with a hash
 * of the line as it read then. Later anyone can ask, with no model and no
 * judgment, whether the line still reads that way.
 *
 * The ledger gets the hash and never the line: what is cited can be source
 * code, and the ledger may be kept somewhere the code is not.
 *
 * A changed basis is a flag for a person, not a verdict. The line may have
 * been reworded and still say the same thing. Nothing reruns on it.
 */

import { createHash } from "node:crypto";

import type { Citation, DecisionRecord } from "../contracts/decision.js";

/**
 * `holds`: the line reads as it did. `moved`: it reads as it did, on another line. `changed`: the file no longer has it. `gone`: no such file.
 * `unread`: the file could not be looked for (the reader threw), so nothing is known about the line. It is an error, not a standing, and never stale.
 */
export type BasisStanding = "holds" | "moved" | "changed" | "gone" | "unread";

/**
 * The file and line a citation names, when it names one. A URL, a rule id or a section name is not pinned.
 * A single word before the colon is a file when it has an extension (`constitution.md:40`) and a rule id
 * when it has none (`rule:12`), so a file in the repository root with no extension (`Makefile:3`) is not pinned.
 */
export function citedLine(cite: string): { path: string; line: number } | null {
  const m = /^\s*([^\s:][^\s:]*):(\d+)(?:[-:]\d+)?\s*$/.exec(cite);
  if (!m) return null;
  const path = m[1]!;
  const line = Number(m[2]);
  // A path inside the workspace and nowhere else: what is read here is hashed onto the ledger.
  if (path.startsWith("/") || path.split("/").includes("..") || line < 1) return null;
  if (!path.includes("/") && !/[^.]\.[A-Za-z0-9]+$/.test(path)) return null;
  return { path, line };
}

/** Leading and trailing space is layout, not content: a re-indented line is the same line. */
const hashOf = (text: string): string => createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);

/** The pin for one line of a file, or null when the file has no such line or the line is blank. */
export function pinLine(fileText: string, line: number): NonNullable<Citation["pin"]> | null {
  const text = fileText.split("\n")[line - 1];
  return text === undefined || !text.trim() ? null : { line, sha256: hashOf(text) };
}

/** How a pinned line stands against the file as it is now (`null`: the file is not there). */
export function standingOf(pin: NonNullable<Citation["pin"]>, fileText: string | null): BasisStanding {
  if (fileText === null) return "gone";
  const lines = fileText.split("\n");
  if (lines[pin.line - 1] !== undefined && hashOf(lines[pin.line - 1]!) === pin.sha256) return "holds";
  return lines.some((l) => l.trim() && hashOf(l) === pin.sha256) ? "moved" : "changed";
}

/**
 * Pin every `path:line` citation of these records. `read` gives a file's text
 * as the deciding step left it, or null. A citation that names a line the
 * file does not have is left unpinned and named in `missing`: the agent cited
 * something that is not there. The decision is kept either way.
 */
export async function pinBasis(records: DecisionRecord[], read: (path: string) => Promise<string | null>): Promise<{ records: DecisionRecord[]; missing: string[] }> {
  const files = new Map<string, string | null>();
  const missing: string[] = [];
  const pinned: DecisionRecord[] = [];
  for (const record of records) {
    const basis: Citation[] = [];
    for (const b of record.basis) {
      const at = citedLine(b.cite);
      if (!at) {
        basis.push(b);
        continue;
      }
      if (!files.has(at.path)) files.set(at.path, await read(at.path).catch(() => null));
      const text = files.get(at.path) ?? null;
      const pin = text === null ? null : pinLine(text, at.line);
      if (!pin) missing.push(`${record.ref.id.split("/").at(-1)}: basis cites ${b.cite}, and ${text === null ? "there is no such file" : "the file has no text on that line"}`);
      basis.push(pin ? { ...b, pin } : b);
    }
    pinned.push({ ...record, basis });
  }
  return { records: pinned, missing };
}

export interface BasisCheck {
  cite: string;
  standing: BasisStanding;
  /** With `unread`: why the file could not be read. */
  error?: string;
}

/**
 * Every pinned citation of a record against the files as `read` gives them now. Unpinned citations are not judged.
 * `read` gives null for a file that is not there and throws when it could not look: the first is `gone`, the
 * second `unread` with what was thrown.
 */
export async function checkBasis(record: DecisionRecord, read: (path: string) => Promise<string | null>): Promise<BasisCheck[]> {
  const out: BasisCheck[] = [];
  for (const b of record.basis) {
    const at = b.pin ? citedLine(b.cite) : null;
    if (!at || !b.pin) continue;
    try {
      out.push({ cite: b.cite, standing: standingOf(b.pin, await read(at.path)) });
    } catch (err) {
      out.push({ cite: b.cite, standing: "unread", error: ((err as Error).message ?? String(err)).split("\n")[0]!.slice(0, 400) });
    }
  }
  return out;
}

/** A basis that no longer reads as it did when the decision was made. */
export const isStale = (checks: readonly BasisCheck[]): boolean => checks.some((c) => c.standing === "changed" || c.standing === "gone");
