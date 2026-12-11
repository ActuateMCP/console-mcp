/**
 * Client-side matching of parsed entries against Console-style filters, for entries that
 * are already in memory (a recording session's buffer, or a stream filtered more broadly).
 * Mirrors buildPredicate()'s semantics so a filter means the same thing either way.
 */
import type { Entry } from "./entries.js";
import type { Filters } from "./filters.js";

export type Level = "default" | "info" | "debug";

/**
 * Build a function that says whether an entry matches `f`.
 *
 * - Empty strings and an empty message_type list mean "no filter", as in buildPredicate().
 * - process: exact, case-sensitive (like `process ==`).
 * - library: the sender image's file name, case-insensitive (like `senderImagePath ENDSWITH[c] "/<lib>"`).
 * - message_contains and exclude.message_contains: case-insensitive substring.
 * - message_type: compares against the entry's type ("Default", "Error", ...) case-insensitively.
 * - thread_id / activity_id: read from `entry.details`, which only exists when the entries were
 *   produced with `detail: true`. Entries without those details never match these filters.
 *   activity_id also matches the parent activity, like buildPredicate().
 * - level: when given, drops Info/Debug entries the level would not include. Omit it when the
 *   entries' source already applied a level (e.g. a session's `log stream --level`).
 * - predicate: throws, because an NSPredicate can only be evaluated by `log` itself.
 */
export function entryMatcher(f: Filters, level?: Level): (e: Entry) => boolean {
  if (f.predicate !== undefined) {
    throw new Error(
      "`predicate` (raw NSPredicate) can't be evaluated here, only by `log` itself. " +
        "Use the structured filters (process, subsystem, category, library, message_contains, message_type, exclude), " +
        "or put the predicate on the recording session when you start it with log_stream_start.",
    );
  }
  const lc = (s: string | undefined) => (s ?? "").toLowerCase();
  const types = f.message_type?.length ? f.message_type.map((t) => t.toLowerCase()) : undefined;
  const needle = f.message_contains ? lc(f.message_contains) : undefined;
  const library = f.library ? lc(f.library) : undefined;
  const ex = f.exclude;
  const exProcess = ex?.process;
  const exSubsystem = ex?.subsystem;
  const exCategory = ex?.category;
  const exLibrary = ex?.library?.map(lc);
  // An empty string excludes nothing, as `NOT eventMessage CONTAINS[c] ""` in `log`.
  const exMessage = ex?.message_contains?.filter((m) => m !== "").map(lc);

  return (e) => {
    const type = lc(e.type);
    if (level === "default" && (type === "info" || type === "debug")) return false;
    if (level === "info" && type === "debug") return false;
    if (types && !types.includes(type)) return false;
    if (f.process && e.process !== f.process) return false;
    if (f.pid !== undefined && e.pid !== f.pid) return false;
    if (f.subsystem && e.subsystem !== f.subsystem) return false;
    if (f.category && e.category !== f.category) return false;
    if (library !== undefined && lc(e.sender) !== library) return false;
    if (needle !== undefined && !lc(e.message).includes(needle)) return false;
    if (f.thread_id !== undefined && e.details?.thread_id !== f.thread_id) return false;
    if (
      f.activity_id !== undefined &&
      e.details?.activity_id !== f.activity_id &&
      e.details?.parent_activity_id !== f.activity_id
    ) {
      return false;
    }
    if (exProcess?.includes(e.process)) return false;
    if (e.subsystem !== undefined && exSubsystem?.includes(e.subsystem)) return false;
    if (e.category !== undefined && exCategory?.includes(e.category)) return false;
    if (exLibrary?.includes(lc(e.sender))) return false;
    if (exMessage?.some((m) => lc(e.message).includes(m))) return false;
    return true;
  };
}

/** Whether `f` uses thread_id/activity_id, which need entries recorded with `detail: true`. */
export function needsDetails(f: Filters): boolean {
  return f.thread_id !== undefined || f.activity_id !== undefined;
}
