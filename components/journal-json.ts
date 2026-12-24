import type { JournalRowView } from "../src/domain/view.ts";

/** The journal entry a row stands for: the chain fields only, in the order the chain hashes them. */
export function entryFromRow(row: JournalRowView): Record<string, unknown> {
  const entry: Record<string, unknown> = { i: row.i, at: row.at, type: row.type };
  if (row.stepId !== undefined) entry.stepId = row.stepId;
  entry.data = row.data;
  entry.prev = row.prev;
  entry.hash = row.hash;
  return entry;
}

export function journalJson(rows: JournalRowView[]): string {
  return JSON.stringify(rows.map(entryFromRow), null, 2);
}

/** The approval hash a row carries, when its data holds one (for the small stamp). */
export function approvalHashOf(row: JournalRowView): string | undefined {
  const d = row.data;
  if (typeof d === "object" && d !== null && !Array.isArray(d)) {
    const h = (d as Record<string, unknown>).hash;
    if (typeof h === "string" && /^[0-9a-f]{8,64}$/i.test(h)) return h;
  }
  return undefined;
}
