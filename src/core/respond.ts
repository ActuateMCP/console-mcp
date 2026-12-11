/** MCP tool result helpers. */

/**
 * Compact JSON for agents: one line per top-level field and one line per array item (log entries,
 * table rows). No indentation, so no tokens are spent on whitespace, but still easy to scan.
 */
export function compactJson(data: unknown): string {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return JSON.stringify(data);
  const lines = Object.entries(data).map(([k, v]) => {
    const key = JSON.stringify(k);
    if (Array.isArray(v) && v.length) return `${key}: [\n${v.map((x) => JSON.stringify(x)).join(",\n")}\n]`;
    return `${key}: ${JSON.stringify(v)}`;
  });
  return `{\n${lines.join(",\n")}\n}`;
}

export const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: compactJson(data) }] });
export const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
export const fail = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
});

import { MAX_RESULT_CHARS } from "./config.js";

export { MAX_RESULT_CHARS };

/** A list of entries in a result, and which end of it to keep when the result is too large. */
export interface EntryList {
  entries: readonly unknown[];
  /** "first": keep the earliest items (drop from the end); "last": keep the latest ones. */
  keep: "first" | "last";
}

/**
 * How many items of each list fit under MAX_RESULT_CHARS when returned with `rest` (every other field of the
 * result) and, if anything is left out, trimmedNote(n, how). Lists are filled in the order given, so earlier
 * lists win. At least one item in all is kept when there is any, so a result never comes back empty just
 * because one entry is large. The few counters that change with the trim (`returned` ...) are allowed for.
 */
export function fitEntries(rest: Record<string, unknown>, lists: EntryList[], how: string): number[] {
  const total = lists.reduce((n, l) => n + l.entries.length, 0);
  // compactJson puts each item on its own line: `"key": [\n` + items joined by ",\n" + `\n]`.
  let used = compactJson({ ...rest, ...trimmedNote(total, how) }).length + lists.length * 64;
  let any = false;
  return lists.map((l) => {
    let n = 0;
    const order = l.keep === "first" ? l.entries : [...l.entries].reverse();
    for (const e of order) {
      const size = JSON.stringify(e).length + 2;
      if (used + size > MAX_RESULT_CHARS && any) break;
      used += size;
      any = true;
      n++;
    }
    return n;
  });
}

/** The fields a result gets when `n` entries were left out to stay under MAX_RESULT_CHARS; `how` says how to narrow. */
export function trimmedNote(n: number, how: string): Record<string, unknown> {
  return n > 0 ? { trimmed_for_size: n, size_note: `Left out to keep the result under ${MAX_RESULT_CHARS} chars. ${how}` } : {};
}
