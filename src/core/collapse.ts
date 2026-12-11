/** Collapsing repeated log lines, and message templates for grouping similar messages. */
import { z } from "zod";
import type { Entry } from "./entries.js";

/**
 * - "none": entries unchanged.
 * - "consecutive": a run of identical entries becomes one (like `uniq`), so order and gaps stay visible.
 * - "all": every identical entry anywhere in the batch merges into its first occurrence (like `sort | uniq -c`, but in order of first appearance).
 *   Tools that return the newest N (log_show, log_stream_stop) keep the N groups whose last repeat is newest, still listed by first occurrence.
 */
export const COLLAPSE_MODES = ["none", "consecutive", "all"] as const;
export type CollapseMode = (typeof COLLAPSE_MODES)[number];

/** The `collapse` input for tools that return entries (log_show, log_stream, log_stream_read, log_stream_stop). */
export const collapseShape = {
  collapse: z
    .enum(COLLAPSE_MODES)
    .default("consecutive")
    .describe(
      "Merge repeated entries into one with `repeats`, `last_time` (and `pids`): 'consecutive' (default) merges back-to-back runs, 'all' every repeat (listed by first occurrence), 'none' nothing.",
    ),
};

/** Most distinct pids listed on one collapsed entry; later distinct pids are not listed. */
export const MAX_COLLAPSED_PIDS = 20;

/**
 * An entry that may stand for several identical ones. `repeats`, `last_time` and `pids` are only present
 * when the entry stands for more than one. All other fields (including pid and `details`) are the first occurrence's.
 */
export type CollapsedEntry = Entry & {
  /** How many entries this one stands for (>= 2). */
  repeats?: number;
  /** Time of the last of them (`time` is the first). */
  last_time?: string;
  /** Distinct pids among them, first-seen order, when they are not all the same pid (capped at MAX_COLLAPSED_PIDS). */
  pids?: number[];
};

/**
 * Two entries repeat when type, process, subsystem, category, sender and message are all equal;
 * time, pid, and `details` may differ. Messages are compared after the MAX_MSG_CHARS truncation done at parse time.
 */
function repeatKey(e: Entry): string {
  return JSON.stringify([e.type, e.process, e.subsystem ?? "", e.category ?? "", e.sender ?? "", e.message]);
}

function absorb(into: CollapsedEntry, e: Entry): void {
  into.repeats = (into.repeats ?? 1) + 1;
  into.last_time = e.time;
  if (e.pid !== into.pid || into.pids) {
    const pids = into.pids ?? [into.pid];
    if (!pids.includes(e.pid) && pids.length < MAX_COLLAPSED_PIDS) pids.push(e.pid);
    if (pids.length > 1) into.pids = pids;
  }
}

/** Merge repeated entries (see CollapseMode). "none" returns `entries` itself; otherwise returns new objects and leaves the input untouched. */
export function collapseRepeats(entries: Entry[], mode: CollapseMode): CollapsedEntry[] {
  if (mode === "none") return entries;
  const out: CollapsedEntry[] = [];
  if (mode === "consecutive") {
    let prevKey: string | undefined;
    for (const e of entries) {
      const k = repeatKey(e);
      const last = out[out.length - 1];
      if (last && k === prevKey) absorb(last, e);
      else out.push({ ...e });
      prevKey = k;
    }
    return out;
  }
  const seen = new Map<string, CollapsedEntry>();
  for (const e of entries) {
    const k = repeatKey(e);
    const first = seen.get(k);
    if (first) absorb(first, e);
    else {
      const c: CollapsedEntry = { ...e };
      seen.set(k, c);
      out.push(c);
    }
  }
  return out;
}

/** Longest template returned by messageTemplate (an ellipsis is appended when cut). */
export const MAX_TEMPLATE_CHARS = 200;

// Order matters: each rule runs on the output of the previous ones, and placeholders (<num> etc.)
// contain no digits or hex runs, so later rules never rewrite them.
const TEMPLATE_RULES: [RegExp, string][] = [
  // UUIDs, e.g. 507DAABD-CFDA-0445-289D-BE433F82686B
  [/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, "<uuid>"],
  // Byte dumps as NSData prints them, e.g. <4c 00 10 06> or <4c001006 dd8cb768>
  [/<[0-9a-fA-F]{2,}(?: [0-9a-fA-F]{2,})*>/g, "<bytes>"],
  // 0x-prefixed hex: flags, pointers, error codes
  [/\b0[xX][0-9a-fA-F]+\b/g, "<hex>"],
  // MAC / Bluetooth addresses
  [/\b[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5}\b/g, "<mac>"],
  // IPv4 with optional port
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "<ip>"],
  // Bare hex runs of 8+ chars with at least one digit and one a-f letter: hashes, addresses without 0x
  [/\b(?=[0-9a-fA-F]*\d)(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{8,}\b/g, "<hex>"],
  // One-letter-prefixed counters, as in network logs' [C123.1.2] or [L45]: keep the letter
  [/\b([A-Za-z])\d+(?=\b|\.)/g, "$1<num>"],
  // Numbers, incl. negative, decimal, dotted (versions) and exponents; a trailing unit stays (100ms -> <num>ms).
  // Digits inside identifiers (x86_64, abc123, com.foo2, 0F3E) are left alone.
  [/(?<![A-Za-z0-9_])-?\d+(?:\.\d+)*(?:[eE][-+]?\d+)?(?![A-Za-z]*\d)/g, "<num>"],
  [/\s+/g, " "],
];

/**
 * Normalise a message so that messages differing only in variable parts group together.
 * Replaces UUIDs (<uuid>), byte dumps (<bytes>), 0x-hex and long bare hex (<hex>), MAC addresses (<mac>),
 * IPv4[:port] (<ip>), and numbers (<num>, incl. negative/decimal/versions; one-letter prefixes like C123 keep the letter),
 * collapses whitespace, and caps the result at MAX_TEMPLATE_CHARS.
 * Deliberately NOT replaced: file paths, quoted strings, and words with embedded digits, since those usually say
 * *what* the message is about (which file, which key); numbers and UUIDs inside paths are still replaced.
 */
export function messageTemplate(msg: string): string {
  // Only the head matters for grouping; bound the regex work on huge messages. Cut at a space when
  // there is one, so a variable part (UUID, number, ...) isn't cut in half and left untemplated.
  const cut = msg.length > MAX_TEMPLATE_CHARS * 4;
  let t = cut ? msg.slice(0, MAX_TEMPLATE_CHARS * 4) : msg;
  if (cut) {
    const space = t.search(/\s\S*$/);
    if (space > 0) t = t.slice(0, space);
  }
  for (const [re, rep] of TEMPLATE_RULES) t = t.replace(re, rep);
  t = t.trim();
  return cut || t.length > MAX_TEMPLATE_CHARS ? t.slice(0, MAX_TEMPLATE_CHARS) + "…" : t;
}
