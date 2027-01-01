/**
 * A review finding as the ledger keeps it: its structure, never its sentence.
 * The sentence can quote the code under review, so it stays in the findings
 * file and the record names the line it is on.
 */

/** What a finding says about the work. The first two fail a node; the others never do. */
export const FINDING_SEVERITIES = ["blocker", "major", "minor", "model-gap"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export interface FindingRecord {
  severity: FindingSeverity;
  /** One of the engagement's `findings.classes`. Absent only where the engagement declares none. */
  class?: string;
  /** Where in the work it points: a `file:line`, or the place a missing part should have been. */
  at?: string;
  /** The line of the spec, or the project rule, it is held against. */
  against: string;
  /** The line of the findings file it is on, from 1: where its sentence is. */
  line: number;
}
