/** Console-style search filters, NSPredicate building, and saved searches. */
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { z } from "zod";

// ---------- unified log helpers ----------

/** log's --last format: a positive amount with a unit (30s, 5m, 2h, 1d), or "boot". `0s` would make `log` scan the whole store. */
export const DURATION = /^(0*[1-9]\d*[smhd]|boot)$/;
export const DURATION_MESSAGE = "Use a positive amount with a unit: 30s, 5m, 2h, 1d (or 'boot' where allowed)";
/** `last` for log_show / log_summary. */
export const lastSchema = z.string().regex(DURATION, DURATION_MESSAGE);

/**
 * The time forms `log --start/--end` takes: 'YYYY-MM-DD HH:MM:SS' or 'YYYY-MM-DD', the first optionally
 * followed by a UTC offset (+hhmm). 'YYYY-MM-DD HH:MM' is accepted here too; normalizeDate() adds the seconds.
 */
export const DATE = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?(?:([+-])(\d{2})(\d{2}))?)?$/;
export const DATE_MESSAGE = "Use 'YYYY-MM-DD HH:MM:SS', 'YYYY-MM-DD HH:MM' or 'YYYY-MM-DD' (local time; a +hhmm offset may follow the time)";

interface DateParts {
  ms: number; // the moment, ms since the epoch
  text: string; // 'YYYY-MM-DD HH:MM:SS[+hhmm]' or 'YYYY-MM-DD', as `log` takes it
}

function parseDate(s: string): DateParts | undefined {
  const m = DATE.exec(s);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, sec, sign, oh, om] = m;
  const n = (x: string | undefined) => Number(x ?? 0);
  // Check the fields with UTC arithmetic (no DST gaps), so 2026-02-30 or 25:61 are refused, not rolled over.
  const utc = new Date(Date.UTC(n(y), n(mo) - 1, n(d), n(h), n(mi), n(sec)));
  const valid =
    utc.getUTCFullYear() === n(y) &&
    utc.getUTCMonth() === n(mo) - 1 &&
    utc.getUTCDate() === n(d) &&
    utc.getUTCHours() === n(h) &&
    utc.getUTCMinutes() === n(mi) &&
    utc.getUTCSeconds() === n(sec) &&
    n(oh) <= 14 &&
    n(om) <= 59;
  if (!valid) return undefined;
  if (h === undefined) return { ms: new Date(n(y), n(mo) - 1, n(d)).getTime(), text: s };
  const offset = sign === undefined ? "" : `${sign}${oh}${om}`;
  const ms =
    sign === undefined
      ? new Date(n(y), n(mo) - 1, n(d), n(h), n(mi), n(sec)).getTime()
      : utc.getTime() - (sign === "-" ? -1 : 1) * (n(oh) * 60 + n(om)) * 60_000;
  return { ms, text: `${y}-${mo}-${d} ${h}:${mi}:${sec ?? "00"}${offset}` };
}

/** Whether `s` is one of the accepted date forms and a real date and time. */
export const isValidDate = (s: string) => parseDate(s) !== undefined;

/** A `start` / `end` argument: one of the DATE forms, and a date that exists. */
export const dateSchema = z.string().regex(DATE, DATE_MESSAGE).refine(isValidDate, { message: "No such date or time" });

/**
 * A start/end value as `log` takes it: 'YYYY-MM-DD HH:MM' gets ':00' added; the other forms are kept.
 * Throws for anything else, including dates that don't exist (2026-02-30, 25:61).
 */
export function normalizeDate(s: string): string {
  return readDate(s).text;
}

function readDate(s: string): DateParts {
  const p = parseDate(s);
  if (p) return p;
  throw new Error(DATE.test(s) ? `No such date or time: '${s}'` : `Can't read the time '${s}'. ${DATE_MESSAGE}`);
}

/** The moment a DATE-form time stands for (local time unless it has an offset), in ms since the epoch. Throws like normalizeDate(). */
export function dateMs(s: string): number {
  return readDate(s).ms;
}

/** Throw if `start` is later than `end` (both DATE forms; either may be missing). */
export function checkTimeRange(start: string | undefined, end: string | undefined): void {
  if (start === undefined || end === undefined) return;
  if (dateMs(start) > dateMs(end)) throw new Error(`\`start\` (${start}) is after \`end\` (${end})`);
}

/**
 * Why a raw predicate can't be safely AND-ed with other filters: parentheses that don't balance
 * (outside quoted strings) or a string that isn't closed. A predicate like `a") OR ("b` would
 * otherwise escape the parentheses it is wrapped in. Undefined when it's fine.
 */
export function predicateBalanceProblem(pred: string): string | undefined {
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < pred.length; i++) {
    const ch = pred[i];
    if (quote) {
      if (ch === "\\") i++; // an escaped character, e.g. \" inside "..."
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) return "a `)` has no matching `(`";
  }
  if (quote) return `a ${quote === '"' ? "double" : "single"} quote isn't closed`;
  if (depth > 0) return "a `(` isn't closed";
  return undefined;
}

/** A raw NSPredicate argument: refused before anything runs if it isn't balanced. */
const predicateSchema = z.string().superRefine((p, ctx) => {
  const problem = predicateBalanceProblem(p);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

/** Quote a value for an NSPredicate string literal. A raw line break ends the literal, so it is escaped too. */
export const q = (s: string) =>
  `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;

export const MESSAGE_TYPES = ["default", "info", "debug", "error", "fault"] as const;

export const excludeSchema = z
  .object({
    process: z.array(z.string()).optional(),
    subsystem: z.array(z.string()).optional(),
    category: z.array(z.string()).optional(),
    library: z.array(z.string()).optional(),
    message_contains: z.array(z.string()).optional(),
  })
  .strict();

/** pids on Apple platforms are 0 (kernel) to 99999. */
const PID = z.number().int().min(0).max(99_999);
/** Thread and activity IDs start at 1. */
const ID = z.number().int().min(1);

/** Console.app's search tokens, as structured fields. */
export const searchSchema = z
  .object({
    process: z.string().optional(),
    pid: PID.optional(),
    subsystem: z.string().optional(),
    category: z.string().optional(),
    library: z.string().optional(),
    message_contains: z.string().optional(),
    message_type: z.array(z.enum(MESSAGE_TYPES)).optional(),
    thread_id: ID.optional(),
    activity_id: ID.optional(),
    exclude: excludeSchema.optional(),
    predicate: predicateSchema.optional(),
  })
  .strict();

export type Filters = z.infer<typeof searchSchema>;

export function buildPredicate(f: Filters): string | undefined {
  const parts: string[] = [];
  if (f.process) parts.push(`process == ${q(f.process)}`);
  if (f.pid !== undefined) parts.push(`processID == ${f.pid}`);
  if (f.subsystem) parts.push(`subsystem == ${q(f.subsystem)}`);
  if (f.category) parts.push(`category == ${q(f.category)}`);
  if (f.library) parts.push(`senderImagePath ENDSWITH[c] ${q("/" + f.library)}`);
  if (f.message_contains) parts.push(`eventMessage CONTAINS[c] ${q(f.message_contains)}`);
  if (f.message_type?.length) parts.push(`(${f.message_type.map((t) => `messageType == ${t}`).join(" OR ")})`);
  if (f.thread_id !== undefined) parts.push(`threadIdentifier == ${f.thread_id}`);
  if (f.activity_id !== undefined) {
    parts.push(`(activityIdentifier == ${f.activity_id} OR parentActivityIdentifier == ${f.activity_id})`);
  }
  const ex = f.exclude;
  if (ex) {
    for (const v of ex.process ?? []) parts.push(`NOT process == ${q(v)}`);
    for (const v of ex.subsystem ?? []) parts.push(`NOT subsystem == ${q(v)}`);
    for (const v of ex.category ?? []) parts.push(`NOT category == ${q(v)}`);
    for (const v of ex.library ?? []) parts.push(`NOT senderImagePath ENDSWITH[c] ${q("/" + v)}`);
    for (const v of ex.message_contains ?? []) parts.push(`NOT eventMessage CONTAINS[c] ${q(v)}`);
  }
  if (f.predicate) {
    const problem = predicateBalanceProblem(f.predicate);
    if (problem) throw new Error(`predicate: ${problem}`);
    parts.push(`(${f.predicate})`);
  }
  return parts.length ? parts.join(" AND ") : undefined;
}

// ---------- saved searches (Console.app's "Save" search bar button) ----------

export const SAVED_PATH =
  process.env.CONSOLE_MCP_SAVED_SEARCHES ??
  path.join(os.homedir(), "Library/Application Support/console-mcp/saved-searches.json");

export const savedFileSchema = z.record(z.string(), searchSchema);

export async function loadSaved(): Promise<Record<string, Filters>> {
  let raw: string;
  try {
    raw = await fs.readFile(SAVED_PATH, "utf8");
  } catch (e) {
    // Only a missing file means "nothing saved yet"; anything else (permissions, a folder) must not be
    // treated as empty, or the next save would replace the file.
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return {};
    throw e;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${SAVED_PATH} is not a valid saved-searches file: ${e instanceof Error ? e.message : String(e)}`);
  }
  const r = savedFileSchema.safeParse(json);
  if (!r.success) throw new Error(`${SAVED_PATH} is not a valid saved-searches file: ${r.error.message}`);
  return r.data;
}

let tmpSeq = 0;

export async function writeSaved(all: Record<string, Filters>) {
  await fs.mkdir(path.dirname(SAVED_PATH), { recursive: true });
  // A unique temp name, so two writes never rename each other's temp file away.
  const tmp = `${SAVED_PATH}.${process.pid}.${++tmpSeq}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(all, null, 2));
    await fs.rename(tmp, SAVED_PATH);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

let savedQueue: Promise<unknown> = Promise.resolve();

/**
 * Read, change and write the saved searches as one step. Calls run one at a time, so concurrent
 * save_search / delete_saved_search calls don't lose each other's changes.
 */
export function updateSaved<T>(change: (all: Record<string, Filters>) => T): Promise<T> {
  const run = savedQueue.then(async () => {
    const all = await loadSaved();
    const result = change(all);
    await writeSaved(all);
    return result;
  });
  savedQueue = run.catch(() => undefined);
  return run;
}

/** Only the filter fields of `a` (a tool's arguments). */
export function pickFilters(a: Filters): Filters {
  return {
    process: a.process,
    pid: a.pid,
    subsystem: a.subsystem,
    category: a.category,
    library: a.library,
    message_contains: a.message_contains,
    message_type: a.message_type,
    thread_id: a.thread_id,
    activity_id: a.activity_id,
    exclude: a.exclude,
    predicate: a.predicate,
  };
}

/**
 * A saved search's filters combined with ones given directly: a direct value replaces the saved
 * one for that field, except that both predicates apply (AND) and both exclude lists apply (merged).
 */
export function mergeFilters(base: Filters, direct: Filters): Filters {
  const pick = pickFilters(direct);
  const merged: Filters = { ...base };
  for (const [k, v] of Object.entries(pick)) if (v !== undefined) Object.assign(merged, { [k]: v });
  // Both predicates apply.
  if (base.predicate && pick.predicate) merged.predicate = `(${base.predicate}) AND (${pick.predicate})`;
  // Both sets of exclusions apply too: excluding more doesn't undo the saved search's exclusions.
  if (base.exclude && pick.exclude) {
    const a = base.exclude;
    const b = pick.exclude;
    const both = (x: string[] | undefined, y: string[] | undefined) => (x || y ? [...new Set([...(x ?? []), ...(y ?? [])])] : undefined);
    merged.exclude = {
      process: both(a.process, b.process),
      subsystem: both(a.subsystem, b.subsystem),
      category: both(a.category, b.category),
      library: both(a.library, b.library),
      message_contains: both(a.message_contains, b.message_contains),
    };
  }
  return merged;
}

/** The saved search `name` from `all`, or an error listing the saved ones. */
export function savedSearch(all: Record<string, Filters>, name: string): Filters {
  const base = Object.hasOwn(all, name) ? all[name] : undefined;
  if (!base) throw new Error(`No saved search "${name}". Saved: ${Object.keys(all).join(", ") || "none"}`);
  return base;
}

/** Merge a saved search (if named) with filters given directly, as mergeFilters() does. */
export async function resolveFilters(a: Filters & { saved_search?: string }): Promise<Filters> {
  const { saved_search, ...direct } = a;
  if (!saved_search) return pickFilters(direct);
  return mergeFilters(savedSearch(await loadSaved(), saved_search), direct);
}

/** Attach a description only to the full variant; the brief one says "as in log_show" once instead. */
function say<T extends z.ZodType>(schema: T, text: string, full: boolean): T {
  return full ? schema.describe(text) : schema;
}

/**
 * The search fields. log_show carries the full descriptions; the other tools use the brief
 * variant (same fields, no per-field text) so the tool list an agent loads stays small.
 */
function searchFields(full: boolean) {
  return {
    process: say(z.string().optional(), "Exact process name, case-sensitive, e.g. 'bluetoothd'", full),
    pid: say(PID.optional(), "Process ID", full),
    subsystem: say(z.string().optional(), "Exact, case-sensitive, e.g. 'com.apple.bluetooth'", full),
    category: say(z.string().optional(), "Exact, case-sensitive", full),
    library: say(z.string().optional(), "The entry's `sender`: file name of the library/framework that logged it, case-insensitive, e.g. 'AppKit' or 'libxpc.dylib'", full),
    message_contains: say(z.string().optional(), "Case-insensitive substring of the message", full),
    message_type: say(z.array(z.enum(MESSAGE_TYPES)).optional(), "Only these types, e.g. ['error','fault']", full),
    thread_id: ID.optional(),
    activity_id: say(ID.optional(), "An activity and the entries directly under it", full),
    exclude: say(excludeSchema.optional(), "Leave out matches, e.g. {process:['kernel']}", full),
    predicate: say(predicateSchema.optional(), "Raw NSPredicate, AND-ed with the other filters", full),
  };
}

/** How saved_search combines with filters given directly. */
export const SAVED_SEARCH_TEXT =
  "Start from a search saved with save_search. A filter given here replaces the saved one for that field; predicates are AND-ed and exclude lists merged";

/** A saved search's name (to use one; save_search checks new names further). */
export const savedSearchName = z.string().min(1, "saved_search can't be empty");

function filterFields(full: boolean) {
  return {
    ...searchFields(full),
    saved_search: say(savedSearchName.optional(), SAVED_SEARCH_TEXT, full),
    simulator: say(
      z.string().min(1, "simulator must not be empty: give a name, UDID or 'booted' (see list_devices)").optional(),
      "Read a booted simulator's log instead of this Mac's: name, UDID, or 'booted'",
      full,
    ),
    level: say(z.enum(["default", "info", "debug"]).default("default"), "Include info/debug messages", full),
    signposts: say(z.boolean().default(false), "Include signpost events", full),
    detail: say(
      z.boolean().default(false),
      "Add a `details` object per entry (thread, activity and trace IDs, format string, image paths/UUIDs, backtrace). About 3x the output.",
      full,
    ),
  };
}

export const searchShape = searchFields(true);
export const briefSearchShape = searchFields(false);
export const filterShape = filterFields(true);
export const briefFilterShape = filterFields(false);

/** One line for tool descriptions that use the brief shapes. */
export const FILTERS_AS_LOG_SHOW =
  "Filters as in log_show: process, subsystem, category exact and case-sensitive; library (the entry's `sender` file name) and message_contains case-insensitive; " +
  "with saved_search, a filter given directly replaces the saved one (predicates are AND-ed, excludes merged).";

