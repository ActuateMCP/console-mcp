/** log_show, log_stream, recording sessions, log_collect. */
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import {
  briefFilterShape,
  buildPredicate,
  checkTimeRange,
  dateMs,
  dateSchema,
  type Filters,
  FILTERS_AS_LOG_SHOW,
  filterShape,
  lastSchema,
  normalizeDate,
  resolveFilters,
} from "../core/filters.js";
import { collectDeviceArchive, resolveDeviceBackend } from "../core/idevice.js";
import { collectPmd3Archive } from "../core/pmd3.js";
import {
  deviceStreamShape,
  checkArchive,
  ensureMac,
  spawnEnv,
  explainLogFailure,
  levelFlags,
  type HintSource,
  type LogCommand,
  logCommand,
  noEntriesHint,
  onEntries,
  runLog,
  runLogEntries,
  streamCommand,
} from "../core/run.js";
import { track } from "../core/children.js";
import { type CollapseMode, type CollapsedEntry, collapseRepeats, collapseShape } from "../core/collapse.js";
import type { Entry } from "../core/entries.js";
import { fail, fitEntries, ok, trimmedNote } from "../core/respond.js";
import {
  addSessionEntry,
  endSession,
  getSession,
  MAX_SESSIONS,
  sessions,
  sessionSummary,
  setUnread,
  type StreamSession,
  unreadEntries,
} from "../core/sessions.js";
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolvePhysicalDevice } from "../core/devicectl.js";
import { localStamp } from "../core/time.js";
import { server } from "../server.js";
import { z } from "zod";

/**
 * Returns a function that, fed entries in order, gives each the index of the entry
 * collapseRepeats(entries, mode) merges it into (indexes count up from 0 in order of first appearance).
 */
function collapseGroups(mode: CollapseMode): (e: Entry) => number {
  const same = (a: Entry, b: Entry) => collapseRepeats([a, b], "all").length === 1;
  let n = -1;
  let prev: Entry | undefined;
  // First entry of each group so far, bucketed by message.
  const firsts = new Map<string, { e: Entry; i: number }[]>();
  return (e) => {
    if (mode === "consecutive") {
      if (!prev || !same(prev, e)) n++;
      prev = e;
      return n;
    }
    if (mode === "all") {
      const list = firsts.get(e.message);
      const hit = list?.find((f) => same(f.e, e));
      if (hit) return hit.i;
      const g = { e, i: ++n };
      if (list) list.push(g);
      else firsts.set(e.message, [g]);
      return n;
    }
    return ++n;
  };
}

/**
 * Splits `raw` into the entries that collapse into its first (or last) `limit` collapsed entries, and the rest.
 * "last" takes the `limit` groups whose last entry is newest (with collapse "all", a group that started early but
 * is still repeating counts as new); "first" takes the groups that start first.
 */
function pickCollapsed(raw: Entry[], mode: CollapseMode, limit: number, end: "first" | "last") {
  const group = collapseGroups(mode);
  const idx = raw.map(group);
  let keep: (i: number) => boolean;
  if (end === "first") keep = (i) => i < limit;
  else {
    const lastAt: number[] = [];
    idx.forEach((g, j) => (lastAt[g] = j));
    const chosen = new Set(
      lastAt
        .map((j, g) => ({ j, g }))
        .sort((x, y) => y.j - x.j)
        .slice(0, limit)
        .map((x) => x.g),
    );
    keep = (i) => chosen.has(i);
  }
  return { taken: raw.filter((_, j) => keep(idx[j])), rest: raw.filter((_, j) => !keep(idx[j])) };
}

/**
 * Picks the entries to return from `raw` (see pickCollapsed), then fewer if the result would pass MAX_RESULT_CHARS
 * with the other fields `rest`. Returns the raw entries used, the rest, and the result's entry fields
 * (`returned`, `collapsed_from`, `entries`, and `trimmed_for_size` when entries were left out for size).
 */
function pickForResult(
  raw: Entry[],
  o: { mode: CollapseMode; limit: number; end: "first" | "last"; rest: Record<string, unknown>; how: string },
) {
  let p = pickCollapsed(raw, o.mode, o.limit, o.end);
  let entries: CollapsedEntry[] = collapseRepeats(p.taken, o.mode);
  const [fit] = fitEntries(o.rest, [{ entries, keep: o.end }], o.how);
  const left = entries.length - fit;
  if (left > 0) {
    p = pickCollapsed(raw, o.mode, fit, o.end);
    entries = collapseRepeats(p.taken, o.mode);
  }
  return {
    ...p,
    /** How many collapsed entries `limit` allowed before any were left out for size. */
    picked: fit + left,
    fields: {
      returned: entries.length,
      ...(entries.length !== p.taken.length ? { collapsed_from: p.taken.length } : {}),
      ...trimmedNote(left, o.how),
      entries,
    },
  };
}

/** The time window a log_show / log_summary call read, as the result reports it. */
export function rangeField(a: { start?: string; end?: string; last?: string; archive?: string }) {
  if (a.start) return { start: a.start, ...(a.end ? { end: a.end } : {}) };
  if (!a.archive || a.last) return { last: a.last ?? "5m", ...(a.archive ? { counted_from: "archive end" } : {}) };
  return "whole archive";
}

/** save_to must be an absolute path to a new file in an existing folder; checked before the query runs. */
async function checkSaveTo(p: string): Promise<void> {
  if (!path.isAbsolute(p)) throw new Error("save_to must be an absolute path");
  const dir = await fs.stat(path.dirname(p)).catch(() => undefined);
  if (!dir?.isDirectory()) throw new Error(`save_to's folder ${path.dirname(p)} doesn't exist`);
  if (await fs.lstat(p).catch(() => undefined)) throw new Error(`save_to ${p} already exists; choose a new file name`);
}

/**
 * The gist of a stream process's error output: `log`'s explanation, without simctl's wrapper and
 * "Underlying error" chain, on one line (raw output cut at 300 characters).
 */
function failureGist(stderr: string): string {
  const explained = explainLogFailure(stderr).trim();
  // simctl: "An error was encountered processing the command (domain=..., code=405):\n<what happened>\nUnderlying error ...".
  const gist = explained
    .replace(/^An error was encountered processing the command \([^)]*\):\s*/, "")
    .split(/\n\s*Underlying error/)[0]
    .replace(/\s+/g, " ")
    .trim();
  const sim = /not booted|current state: Shutdown|Bad or unknown session|Shutting Down/i.test(explained) ? "the simulator shut down: " : "";
  // explainLogFailure's advice for a bad predicate stays whole; only raw tool output is cut.
  const raw = explained === stderr.trim();
  return `${sim}${raw && gist.length > 300 ? gist.slice(0, 300) + "…" : gist}`;
}

/** A short end_reason for a stream process that exited. */
function exitReason(code: number | null, stderr: string): string {
  return `log exited (code ${code})${stderr.trim() ? `: ${failureGist(stderr)}` : ""}`;
}

/** log_show reads up to this many raw entries per returned entry (and at most MAX_SHOW_RAW), so repeats can fill `limit`. */
const SHOW_RAW_PER_ENTRY = 20;
const MAX_SHOW_RAW = 100_000;

type StopReason = "max_entries" | "seconds" | "exited";

/** Runs a live stream until it yields `max` collapsed entries, `seconds` pass, or it exits by itself. */
function streamFor(
  cmd: LogCommand,
  o: { seconds: number; max: number; mode: CollapseMode; detail: boolean },
): Promise<{ entries: Entry[]; hidden: number; stop: StopReason }> {
  return new Promise((resolve, reject) => {
    const got: Entry[] = [];
    const group = collapseGroups(o.mode);
    let hidden = 0;
    let stderr = "";
    let reason: StopReason | undefined;
    const child = track(spawn(cmd.bin, cmd.args, { stdio: ["ignore", "pipe", "pipe"], env: spawnEnv(cmd) }));
    const stop = (r: StopReason) => {
      if (reason) return;
      reason = r;
      child.kill("SIGINT");
    };
    const timer = setTimeout(() => stop("seconds"), o.seconds * 1000);
    const flush = onEntries(
      child,
      cmd,
      o.detail,
      (e) => {
        if (reason) return;
        got.push(e);
        if (group(e) + 1 >= o.max) stop("max_entries");
      },
      () => hidden++,
    );
    child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      flush();
      if (got.length === 0 && !reason && code !== 0) {
        reject(new Error(`log ${cmd.verb} failed (${cmd.source}): ${explainLogFailure(stderr) || `exit code ${code}`}`));
      } else resolve({ entries: got, hidden, stop: reason ?? "exited" });
    });
  });
}

/** "261.3 MB" */
function humanBytes(n: number): string {
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e3).toFixed(1)} KB`;
}

/** Bytes allocated on disk under `dir` (as `du` counts them). */
async function diskUsage(dir: string): Promise<number> {
  const items = await fs.readdir(dir, { withFileTypes: true });
  const sizes = await Promise.all(
    items.map(async (d) => {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) return diskUsage(p);
      const st = await fs.lstat(p);
      return st.blocks * 512;
    }),
  );
  return sizes.reduce((a, b) => a + b, 0);
}

/** A WallTime (ns since 1970) from a .logarchive's Info.plist, in ms, or undefined if missing. */
function plistWallTime(plist: string, key: string): Promise<number | undefined> {
  return new Promise((resolve) =>
    execFile("/usr/bin/plutil", ["-extract", `${key}.WallTime`, "raw", "-o", "-", plist], { timeout: 5000 }, (err, stdout) => {
      const raw = stdout.trim();
      resolve(!err && /^\d+$/.test(raw) && raw !== "0" ? Number(BigInt(raw) / 1_000_000n) : undefined);
    }),
  );
}

const ARCHIVE_PARTS = ["Persist", "Special", "Signpost", "HighVolume", "Live"];

/** Size, covered time range (from Info.plist) and free space for a collected archive. */
async function archiveFacts(output: string, startedMs: number) {
  const tookSeconds = Math.round((Date.now() - startedMs) / 100) / 10;
  const bytes = await diskUsage(output);
  const plist = path.join(output, "Info.plist");
  const [end, ...oldest] = await Promise.all([
    plistWallTime(plist, "EndTimeRef"),
    ...ARCHIVE_PARTS.map((p) => plistWallTime(plist, `${p}Metadata.OldestTimeRef`)),
  ]);
  const known = oldest.filter((t): t is number => t !== undefined);
  const from = known.length ? Math.min(...known) : undefined;
  let free: number | undefined;
  try {
    const st = await fs.statfs(path.dirname(output));
    free = st.bavail * st.bsize;
  } catch {}
  return {
    size_bytes: bytes,
    size: humanBytes(bytes),
    ...(from !== undefined && end !== undefined ? { time_range: { start: localStamp(from), end: localStamp(end) } } : {}),
    took_seconds: tookSeconds,
    ...(free !== undefined ? { disk_free: humanBytes(free) } : {}),
    warning: "Log archives are large; delete this one when you no longer need it.",
  };
}

/** `hidden_own_entries`, when entries caused by this server's own processes were left out. */
const hiddenField = (n: number) => (n ? { hidden_own_entries: n } : {});

/** What a recording session needs beyond StreamSession: its own-entry count and what to say when it records nothing. */
interface SessionExtra {
  hidden: number;
  filters: Filters;
  level: string;
  source: HintSource;
}
const extras = new WeakMap<StreamSession, SessionExtra>();

async function sessionExtra(s: StreamSession) {
  const x = extras.get(s);
  if (!x) return {};
  const hint =
    s.received === 0
      ? { hint: await noEntriesHint(x.filters, { level: x.level, source: x.source, range: "Nothing matched since the session started." }) }
      : {};
  return { ...hiddenField(x.hidden), ...hint };
}

server.registerTool(
  "log_show",
  {
    title: "Search macOS unified log",
    description:
      "Query past entries from the macOS unified log (what Console.app shows). Use `last` (e.g. '10m') or `start`/`end`. " +
      "Returns the most recent `limit` matching entries, oldest first. Filter narrowly — the log is huge; a small `limit` is cheaper. " +
      "Entries caused by this server's own processes are left out (counted in hidden_own_entries).",
    inputSchema: {
      ...filterShape,
      last: lastSchema.optional().describe("Lookback window: 30s, 5m, 2h, 1d, or 'boot' (since last boot). Default 5m"),
      start: dateSchema.optional().describe("'YYYY-MM-DD HH:MM[:SS]' local time (or with +hhmm), or 'YYYY-MM-DD'"),
      end: dateSchema.optional(),
      archive: z
        .string()
        .min(1, "archive can't be empty")
        .optional()
        .describe("Path to a .logarchive to read instead of the live store (e.g. from log_collect). `last` counts back from the archive's end"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(5000)
        .default(50)
        .describe("Most recent entries to return, after `collapse` (which looks at up to 20× as many raw entries). Each is ~300 chars (~700 with detail)"),
      ...collapseShape,
      save_to: z
        .string()
        .min(1, "save_to can't be empty")
        .optional()
        .describe("Also write the entries to this absolute path (a new file) as JSON lines (like Console's Save/Export)"),
    },
  },
  async (a) => {
    try {
      ensureMac();
      if (a.end && !a.start) throw new Error("`end` needs `start`");
      if (a.start && a.last) throw new Error("Use either `last` or `start`/`end`, not both");
      if (a.archive && a.simulator) throw new Error("Use either `archive` or `simulator`, not both");
      checkTimeRange(a.start, a.end);
      if (a.save_to !== undefined) await checkSaveTo(a.save_to);
      const filters = await resolveFilters(a);
      const args = ["show"];
      if (a.archive) {
        await checkArchive(a.archive);
        args.push(a.archive);
      }
      args.push("--style", "ndjson", ...levelFlags(a.level));
      if (a.signposts) args.push("--signpost");
      if (a.start) {
        args.push("--start", normalizeDate(a.start));
        if (a.end) args.push("--end", normalizeDate(a.end));
      } else if (!a.archive || a.last) args.push("--last", a.last ?? "5m");
      const pred = buildPredicate(filters);
      if (pred) args.push("--predicate", pred);

      const base = await logCommand(a.simulator, args);
      // Errors name the archive, not "this Mac".
      const cmd: LogCommand = a.archive ? { ...base, source: a.archive } : base;
      const keepLast = a.collapse === "none" ? a.limit : Math.min(a.limit * SHOW_RAW_PER_ENTRY, MAX_SHOW_RAW);
      const r = await runLogEntries(cmd, { keepLast, timeoutMs: 120_000, detail: a.detail });
      let saved: CollapsedEntry[] | undefined;
      if (a.save_to !== undefined) {
        saved = collapseRepeats(pickCollapsed(r.entries, a.collapse, a.limit, "last").taken, a.collapse);
        await fs.writeFile(a.save_to, saved.map((e) => JSON.stringify(e) + "\n").join(""), { flag: "wx" });
      }
      // Fewer raw entries were kept than matched, so collapsing saw only the newest of them.
      const windowed = a.collapse !== "none" && r.total > r.entries.length;
      const rest = {
        source: cmd.source,
        range: rangeField(a),
        level: a.level,
        predicate: pred ?? null,
        ...(a.save_to !== undefined && saved ? { saved_to: a.save_to, saved_entries: saved.length } : {}),
        total_matched: r.total,
        ...hiddenField(r.hidden),
        ...(windowed ? { collapse_window: { raw_entries: r.entries.length, note: `repeat counts cover only the newest ${r.entries.length} matches` } } : {}),
        ...(r.timedOut
          ? {
              warning:
                "log show hit the 120 s limit before reading the whole range: these entries are from the earliest part of it, not the most recent. " +
                "Narrow the time range or add filters.",
            }
          : {}),
        ...(r.total === 0
          ? {
              hint: await noEntriesHint(filters, {
                level: a.level,
                source: a.archive ? "archive" : a.simulator !== undefined ? "simulator" : "mac",
                range: a.archive ? "Check the archive's time range." : "Or widen the time range (`last` / `start`).",
              }),
            }
          : {}),
      };
      const how = `Lower \`limit\`, narrow the filters or time range${a.detail ? ", or drop `detail`" : ""}.${a.save_to !== undefined ? " save_to has them all." : ""}`;
      const { fields, taken, picked } = pickForResult(r.entries, { mode: a.collapse, limit: a.limit, end: "last", rest, how });
      // The window matters only when the oldest raw entry kept is part of a returned group (its earlier repeats
      // weren't counted) or `limit` wasn't filled (older groups were never seen).
      if (windowed && taken[0] !== r.entries[0] && picked === a.limit) {
        const { collapse_window: _unneeded, ...without } = rest;
        return ok({ ...without, ...fields });
      }
      return ok({ ...rest, ...fields });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "log_stream",
  {
    title: "Stream live macOS log (blocking)",
    description:
      "Capture live unified-log entries for a few seconds; the call blocks until done. " +
      "To record while you do other things (reproduce a bug with other tools), use log_stream_start instead. " +
      "Live times can run a few ms (3–4 measured) later than log_show's for the same entry (log stream converts them differently). " +
      FILTERS_AS_LOG_SHOW,
    inputSchema: {
      ...briefFilterShape,
      ...deviceStreamShape,
      seconds: z.number().min(1).max(120).default(10),
      max_entries: z.number().int().min(1).max(5000).default(500).describe("Stop after this many entries, counted after `collapse`"),
      ...collapseShape,
    },
  },
  async (a) => {
    try {
      ensureMac();
      const { cmd, pred, filters } = await streamCommand(a);
      const r = await streamFor(cmd, { seconds: a.seconds, max: a.max_entries, mode: a.collapse, detail: a.detail });
      const rest = {
        source: cmd.source,
        predicate: pred ?? null,
        seconds: a.seconds,
        stopped_early: r.stop !== "seconds",
        stop_reason: r.stop,
        ...hiddenField(r.hidden),
      };
      const how = `Lower max_entries or seconds, or narrow the filters${a.detail ? ", or drop `detail`" : ""}.`;
      const { fields } = pickForResult(r.entries, { mode: a.collapse, limit: a.max_entries, end: "last", rest, how });
      return ok({
        ...rest,
        ...fields,
        ...(r.entries.length === 0
          ? {
              hint: await noEntriesHint(filters, {
                level: a.level,
                source: a.device !== undefined ? "device" : a.simulator !== undefined ? "simulator" : "mac",
                range: `Nothing matched in ${a.seconds} s.`,
              }),
            }
          : {}),
      });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "log_stream_start",
  {
    title: "Start recording the live log",
    description:
      "Start recording live unified-log entries in the background (like pressing Start in Console.app) and return immediately with a session_id. " +
      "Then reproduce the issue with other tools and call log_stream_read to get what was recorded. Call log_stream_stop when done. " +
      "Filter narrowly: an unfiltered stream produces thousands of entries per second. " +
      "Live times can run a few ms later than log_show's for the same entry. " + FILTERS_AS_LOG_SHOW,
    inputSchema: {
      ...briefFilterShape,
      ...deviceStreamShape,
      max_seconds: z.number().int().min(5).max(3600).default(600).describe("Recording stops by itself after this long"),
      buffer_entries: z
        .number()
        .int()
        .min(100)
        .max(50_000)
        .default(10_000)
        .describe("Max unread entries kept; older unread entries are dropped (and counted) beyond this"),
    },
  },
  async (a) => {
    try {
      ensureMac();
      const live = [...sessions.values()].filter((s) => !s.ended).length;
      if (sessions.size >= MAX_SESSIONS) {
        throw new Error(
          `Too many sessions (${sessions.size}, ${live} running). Stop one with log_stream_stop: ${[...sessions.keys()].join(", ")}`,
        );
      }
      const { cmd, pred, filters } = await streamCommand(a);
      const child = track(spawn(cmd.bin, cmd.args, { stdio: ["ignore", "pipe", "pipe"], env: spawnEnv(cmd) }));
      const s: StreamSession = {
        id: randomUUID().slice(0, 8),
        source: cmd.source,
        format: cmd.format,
        predicate: pred ?? null,
        started: new Date(),
        child,
        deadline: setTimeout(() => endSession(s, `max_seconds (${a.max_seconds}s) reached`), a.max_seconds * 1000),
        buffer: [],
        skip: 0,
        maxBuffer: a.buffer_entries,
        level: a.level,
        detail: a.detail,
        received: 0,
        delivered: 0,
        dropped: 0,
        stderr: "",
        listeners: new Set(),
      };
      const extra: SessionExtra = { hidden: 0, filters, level: a.level, source: a.device !== undefined ? "device" : a.simulator !== undefined ? "simulator" : "mac" };
      extras.set(s, extra);
      const flush = onEntries(
        child,
        cmd,
        a.detail,
        (e) => addSessionEntry(s, e),
        () => extra.hidden++,
      );
      child.stderr?.on("data", (c: Buffer) => {
        if (s.stderr.length < 4000) s.stderr += c.toString();
      });
      child.on("close", (code) => {
        flush();
        if (!s.ended) endSession(s, exitReason(code, s.stderr));
      });

      // Surface an immediate failure (bad predicate, missing binary) instead of a dead session.
      const early = await new Promise<string | null>((resolve) => {
        const t = setTimeout(() => resolve(null), 300);
        child.once("error", (err) => {
          clearTimeout(t);
          resolve(err.message);
        });
        child.once("close", (code) => {
          clearTimeout(t);
          resolve(code === 0 ? null : failureGist(s.stderr) || `log exited with code ${code}`);
        });
      });
      if (early) {
        endSession(s, early);
        throw new Error(`log stream failed: ${early}`);
      }
      sessions.set(s.id, s);
      return ok({ ...sessionSummary(s), max_seconds: a.max_seconds });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "log_stream_read",
  {
    title: "Read a recording session",
    description:
      "Return entries recorded since the last read (oldest first) and mark them read. The session keeps recording. " +
      "If `more` is true, call again to get the rest.",
    inputSchema: {
      session_id: z.string().min(1, "session_id can't be empty"),
      limit: z.number().int().min(1).max(5000).default(500).describe("Most entries to return, after `collapse`"),
      ...collapseShape,
    },
  },
  async (a) => {
    try {
      const s = getSession(a.session_id);
      const extra = await sessionExtra(s);
      // Everything the returned entries stand for is marked read; entries left out for size stay unread.
      const how = "They stay unread: call again.";
      const head = { ...sessionSummary(s), ...extra, more: true };
      const { taken, rest, fields } = pickForResult(unreadEntries(s), { mode: a.collapse, limit: a.limit, end: "first", rest: head, how });
      setUnread(s, rest);
      s.delivered += taken.length;
      return ok({ ...sessionSummary(s), ...extra, more: rest.length > 0, ...fields });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "log_stream_stop",
  {
    title: "Stop a recording session",
    description: "Stop recording, return any unread entries (up to `limit`), and discard the session.",
    inputSchema: {
      session_id: z.string().min(1, "session_id can't be empty"),
      limit: z.number().int().min(0).max(5000).default(500).describe("Most entries to return (the newest), after `collapse`"),
      ...collapseShape,
    },
  },
  async (a) => {
    try {
      const s = getSession(a.session_id);
      endSession(s, "stopped by log_stream_stop");
      // Give `log` a moment to flush its last lines after SIGINT.
      await new Promise<void>((resolve) => {
        if (s.child.exitCode !== null || s.child.signalCode !== null) return resolve();
        const t = setTimeout(resolve, 1000);
        s.child.once("close", () => {
          clearTimeout(t);
          resolve();
        });
      });
      sessions.delete(s.id);
      const unread = unreadEntries(s);
      const extra = await sessionExtra(s);
      const head = { ...sessionSummary(s), ...extra, unread: 0, discarded_unread: unread.length };
      const how = "They were discarded with the session; next time read in parts with log_stream_read before stopping.";
      const { taken, rest, fields } = pickForResult(unread, { mode: a.collapse, limit: a.limit, end: "last", rest: head, how });
      s.delivered += taken.length;
      setUnread(s, []);
      return ok({ ...sessionSummary(s), ...extra, unread: 0, discarded_unread: rest.length, ...fields });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "log_stream_list",
  {
    title: "List recording sessions",
    description: "List background recording sessions started with log_stream_start.",
    inputSchema: {},
  },
  async () =>
    ok({
      sessions: [...sessions.values()].map((s) => ({
        ...sessionSummary(s),
        level: s.level,
        buffer_entries: s.maxBuffer,
        ...(s.detail ? { detail: true } : {}),
        ...hiddenField(extras.get(s)?.hidden ?? 0),
      })),
    }),
);

server.registerTool(
  "log_collect",
  {
    title: "Save a .logarchive",
    description:
      "Snapshot the unified log into a .logarchive (Console.app can open it; log_show can read it via `archive`). " +
      "From this Mac it works for admin accounts. With `device` it pulls the full structured log from a paired iPhone/iPad " +
      "(via pymobiledevice3 if installed, else idevicesyslog; slow: often minutes). Archives are large (hundreds of MB even for a few minutes): delete them when done. " +
      "Then read it with log_show `archive`.",
    inputSchema: {
      output: z.string().min(1, "output can't be empty").describe("Absolute destination path ending in .logarchive"),
      last: z
        .string()
        .regex(/^0*[1-9]\d*[mhd]$/, "Use a positive amount with a unit: 30m, 2h, 1d")
        .optional()
        .describe("How far back: 30m, 2h, 1d. Default 1h unless `start` is given"),
      start: dateSchema.optional().describe("'YYYY-MM-DD HH:MM[:SS]' local time (or with +hhmm), or 'YYYY-MM-DD'"),
      device: z.string().min(1, "device can't be empty").optional().describe("Name or UDID of a paired device (see list_devices)"),
    },
  },
  async (a) => {
    try {
      ensureMac();
      if (!a.output.endsWith(".logarchive")) throw new Error("output must end with .logarchive");
      if (!path.isAbsolute(a.output)) throw new Error("output must be an absolute path");
      if (a.last && a.start) throw new Error("Use either `last` or `start`, not both");
      // A future start collects nothing but still writes a full-size archive.
      if (a.start !== undefined && dateMs(a.start) > Date.now()) throw new Error(`\`start\` (${a.start}) is in the future`);
      if (a.device && process.getuid?.() !== 0) {
        // `log collect --device` needs root; pymobiledevice3 or idevicesyslog can fetch the same archive without it.
        const t = await resolveDeviceBackend(a.device);
        let startUnix: number | undefined;
        if (a.start) startUnix = Math.floor(dateMs(a.start) / 1000);
        else if (a.last) {
          const n = Number(a.last.slice(0, -1));
          const unit = { m: 60, h: 3600, d: 86400 }[a.last.slice(-1)] ?? 60;
          startUnix = Math.floor(Date.now() / 1000) - n * unit;
        }
        const t0 = Date.now();
        if (t.kind === "pymobiledevice3") await collectPmd3Archive(t, a.output, startUnix, 1_800_000);
        else await collectDeviceArchive(t, a.output, startUnix, 1_800_000);
        return ok({
          archive: a.output,
          source: `device ${t.name ?? a.device} (${t.udid})`,
          via: t.kind === "pymobiledevice3" ? `pymobiledevice3 syslog collect${t.native ? " (via Xcode's connection)" : ""}` : "idevicesyslog archive",
          ...(await archiveFacts(a.output, t0)),
          ...(t.kind === "idevicesyslog"
            ? { note: "Devices often ignore the requested time range and send their whole log store; narrow by time with log_show `start`/`last` on this archive." }
            : {}),
        });
      }
      const args = ["collect", "--output", a.output];
      if (a.start) args.push("--start", normalizeDate(a.start));
      else args.push("--last", a.last ?? "1h");
      if (a.device) {
        args.push("--device-udid", (await resolvePhysicalDevice(a.device)).udid);
      }
      const t0 = Date.now();
      await runLog(args, 900_000);
      return ok({ archive: a.output, source: a.device ?? "this Mac", ...(await archiveFacts(a.output, t0)) });
    } catch (e) {
      return fail(e);
    }
  },
);
