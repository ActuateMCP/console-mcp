/** logs_around_crash: the log of a crashed process in the seconds before (and just after) it died. */
import path from "node:path";
import { promises as fs } from "node:fs";
import { buildPredicate, excludeSchema, type Filters, MESSAGE_TYPES, q } from "../core/filters.js";
import { type Entry, entryTimeMs } from "../core/entries.js";
import { ensureMac, levelFlags, type LogCommand, logCommand, runLogEntries } from "../core/run.js";
import { fail, fitEntries, ok, trimmedNote } from "../core/respond.js";
import { formatIps } from "../core/ips.js";
import { collapseRepeats, collapseShape } from "../core/collapse.js";
import { symbolicateIps } from "../core/symbolicate.js";
import { listSimulators, readDeviceCrashLog } from "../core/devicectl.js";
import { describeSymbolication, findReport, nonEmpty } from "./reports.js";
import { server } from "../server.js";
import { z } from "zod";

// ---------- report parsing ----------

export interface CrashInfo {
  process?: string;
  pid?: number;
  /** The crash time exactly as the report gives it. */
  time_text: string;
  /** Crash time in epoch milliseconds. */
  time_ms: number;
  /** When the process started, as the report gives it. */
  launched?: string;
  /** The report's UTC offset in minutes (east of UTC), when it gives one. */
  offset_min?: number;
  path?: string;
  bug_type?: string;
  exception_type?: string;
  exception_subtype?: string;
  exception_message?: string;
  termination_reason?: string;
  event?: string;
  /** End of the event, for resource reports (.diag) that cover a span of time. */
  end_time?: string;
  /** end_time in epoch milliseconds, when it parses and is after the start. */
  end_ms?: number;
  crashed_thread?: string;
  crashed_thread_top_frames: string[];
  /** The process's coalition, e.g. "com.apple.CoreSimulator.SimDevice.<UDID>" for a simulator's processes. */
  coalition?: string;
  /** UDID of the simulator the process ran in, when the report says which one. */
  simulator_udid?: string;
  /** Why the crash is known to be from inside a simulator (set even when the UDID isn't known). */
  simulator_detected_by?: SimDetection;
}

export type SimDetection = "path" | "coalition" | "runtime_path";
const SIM_DETECTION: Record<SimDetection, string> = {
  path: "process path under CoreSimulator/Devices/<UDID>",
  coalition: "coalition CoreSimulator.SimDevice.<UDID>",
  runtime_path: "process path inside a simulator runtime (which simulator is unknown)",
};

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) ? v : undefined);

function parseJsonObj(s: string): Json | undefined {
  try {
    const v: unknown = JSON.parse(s);
    return isObj(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parse times as reports and `log` write them: "2026-12-08 22:47:35.8238 -0600" (reports),
 * "2026-12-08 22:47:30.311751-0600" (log ndjson). Without an offset the time is read as this Mac's local time.
 */
const TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s*(?:([+-])(\d{2}):?(\d{2})|Z)?$/;

export function parseTime(s: string): { ms: number; offset_min?: number } | undefined {
  const m = TIME.exec(s.trim());
  if (!m) return undefined;
  const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
  const frac = m[7] ? Number(`0.${m[7]}`) * 1000 : 0;
  if (m[8]) {
    const off = (m[8] === "-" ? -1 : 1) * (Number(m[9]) * 60 + Number(m[10]));
    return { ms: Date.UTC(y, mo - 1, d, h, mi, se) + frac - off * 60_000, offset_min: off };
  }
  if (s.trim().endsWith("Z")) return { ms: Date.UTC(y, mo - 1, d, h, mi, se) + frac, offset_min: 0 };
  return { ms: new Date(y, mo - 1, d, h, mi, se).getTime() + frac };
}

/** Format whole seconds the way `log show --start/--end` accepts: 'YYYY-MM-DD HH:MM:SS+zzzz' (no fraction, no space before the offset). */
export function logTime(ms: number, offsetMin: number): string {
  const t = new Date(ms + offsetMin * 60_000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const sign = offsetMin < 0 ? "-" : "+";
  const a = Math.abs(offsetMin);
  return (
    `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ` +
    `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}${sign}${p(Math.floor(a / 60))}${p(a % 60)}`
  );
}

const SIM_PATH = /\/CoreSimulator\/Devices\/([0-9A-Fa-f-]{36})\//;
const SIM_COALITION = /CoreSimulator\.SimDevice\.([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})\b/;
/** A simulator runtime's system root: .../RuntimeRoot/... or a mounted runtime under /Library/Developer/CoreSimulator/Volumes/. */
const SIM_RUNTIME_PATH = /\/RuntimeRoot\/|^\/Library\/Developer\/CoreSimulator\/Volumes\//;

/** Which simulator (if any) a process ran in, from its path or coalition. */
function simulatorOf(procPath: string | undefined, coalition: string | undefined): { udid?: string; by?: SimDetection } {
  const p = procPath ? SIM_PATH.exec(procPath)?.[1] : undefined;
  if (p) return { udid: p, by: "path" };
  const c = coalition ? SIM_COALITION.exec(coalition)?.[1] : undefined;
  if (c) return { udid: c, by: "coalition" };
  if (procPath && SIM_RUNTIME_PATH.test(procPath)) return { by: "runtime_path" };
  return {};
}

/** "Label:   value" lines of a text report (first occurrence of each label wins). */
function textFields(t: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of t.split(/\r?\n/)) {
    const m = /^([A-Za-z][A-Za-z /]{0,40}?):\s+(\S.*)$/.exec(line);
    if (m && !out.has(m[1])) out.set(m[1], m[2].trim());
  }
  return out;
}

/** The first `n` frames under "Thread N Crashed:" in a readable report. */
function crashedFrames(t: string, n: number): { thread?: string; frames: string[] } {
  const lines = t.split(/\r?\n/);
  const i = lines.findIndex((l) => /^Thread \d+ Crashed:/.test(l));
  if (i < 0) return { frames: [] };
  const frames: string[] = [];
  for (const l of lines.slice(i + 1)) {
    if (l.trim() === "" || frames.length >= n) break;
    frames.push(l.replace(/\s+/g, " ").trim());
  }
  return { thread: lines[i].replace(/:+\s*$/, "").replace(/::\s*/, ": "), frames };
}

/** Pull process, pid, crash time, exception and crashed-thread frames out of a .ips (JSON) or text .crash/.diag/.spin report. */
export function parseCrashReport(raw: string): CrashInfo {
  const body = raw.replace(/^\uFEFF/, "");
  const nl = body.indexOf("\n");
  const first = (nl >= 0 ? body.slice(0, nl) : body).trim();
  const header = first.startsWith("{") ? parseJsonObj(first) : undefined;

  let process: string | undefined;
  let pid: number | undefined;
  let timeText: string | undefined;
  let procPath: string | undefined;
  let launched: string | undefined;
  let bugType: string | undefined;
  let coalition: string | undefined;

  if (header) {
    bugType = str(header.bug_type) ?? (typeof header.bug_type === "number" ? String(header.bug_type) : undefined);
    const json = parseJsonObj(body.slice(nl + 1).trim());
    if (json) {
      process = str(json.procName);
      pid = int(json.pid);
      timeText = str(json.captureTime);
      procPath = str(json.procPath);
      launched = str(json.procLaunch);
      coalition = str(json.coalitionName);
    }
  }

  // formatIps gives JSON crash reports the same text layout as .crash files; text reports pass through.
  const readable = formatIps(body).text;
  const f = textFields(readable);
  const procField = f.get("Process");
  const pm = procField ? /^(.*?)\s*\[(\d+)\]\s*$/.exec(procField) : null;
  process ??= pm ? pm[1] : (procField ?? f.get("Command"));
  pid ??= pm ? Number(pm[2]) : f.get("PID") !== undefined ? Number.parseInt(f.get("PID") ?? "", 10) : undefined;
  if (pid !== undefined && !Number.isFinite(pid)) pid = undefined;
  timeText ??= f.get("Date/Time");
  procPath ??= f.get("Path");
  launched ??= f.get("Launch Time");
  // Text reports: "Coalition:  com.apple.CoreSimulator.SimDevice.<UDID> [1234]";
  // .diag: 'Resource Coalition: "com.apple.CoreSimulator.SimDevice.<UDID>"(1234)'.
  coalition ??= (f.get("Coalition") ?? f.get("Resource Coalition"))?.replace(/\s*\[\d+\]$/, "").replace(/^"([^"]*)"\(\d+\)$/, "$1");
  if (header) {
    process ??= str(header.procName) ?? str(header.name) ?? str(header.app_name);
    timeText ??= str(header.timestamp);
  }

  if (!timeText) throw new Error("This report has no crash time (no captureTime, Date/Time or timestamp), so there is no window to read the log for.");
  const t = parseTime(timeText);
  if (!t) throw new Error(`Can't read the report's crash time "${timeText}"`);
  const ct = crashedFrames(readable, 5);
  const sim = simulatorOf(procPath, coalition);
  const endTime = f.get("End time");
  const end = endTime !== undefined ? parseTime(endTime) : undefined;
  return {
    process,
    pid,
    time_text: timeText,
    launched,
    time_ms: t.ms,
    offset_min: t.offset_min,
    path: procPath,
    bug_type: bugType,
    exception_type: f.get("Exception Type"),
    exception_subtype: f.get("Exception Subtype"),
    exception_message: f.get("Exception Message"),
    termination_reason: f.get("Termination Reason"),
    event: f.get("Event"),
    end_time: endTime,
    end_ms: end !== undefined && end.ms > t.ms ? end.ms : undefined,
    crashed_thread: ct.thread,
    crashed_thread_top_frames: ct.frames,
    coalition,
    simulator_udid: sim.udid,
    simulator_detected_by: sim.by,
  };
}

/** Like logTime, with milliseconds: 'YYYY-MM-DD HH:MM:SS.mmm+zzzz'. */
function preciseTime(ms: number, offsetMin: number): string {
  const whole = logTime(ms, offsetMin);
  return `${whole.slice(0, 19)}.${String(((ms % 1000) + 1000) % 1000).padStart(3, "0")}${whole.slice(19)}`;
}

/**
 * scope 'related': the process's own lines, plus lines naming it as a whole word (an ICU regex, so a
 * process called "fi" doesn't match "finished"). CONTAINS first: it is cheap and narrows what the regex sees.
 */
export function relatedPredicate(name: string): string {
  const word = `(?s).*(?<!\\w)${name.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&")}(?!\\w).*`;
  return `process == ${q(name)} OR (eventMessage CONTAINS[c] ${q(name)} AND eventMessage MATCHES[c] ${q(word)})`;
}

/** A .diag report spanning at most this long is read whole; a longer one only around its end. */
const MAX_SPAN_MS = 3_600_000;

// ---------- the tool ----------

const SCOPES = ["process", "pid", "related", "all"] as const;

server.registerTool(
  "logs_around_crash",
  {
    title: "Logs around a crash",
    description:
      "Given a crash report, return the log from just before the crash to just after it in `entries`, oldest first " +
      "(entries[crash_index] is the first after it), plus the exception and the crashed thread's top frames. Mac or simulator: `crash_report` (name from list_crash_reports; a simulator must be booted). " +
      "Device: `device` + `device_report` + `archive` (a .logarchive from log_collect {device}, made soon after the crash). " +
      "The Mac keeps only days of log, so old crashes may have none.",
    inputSchema: {
      crash_report: nonEmpty("crash_report").optional().describe("Exact report name from list_crash_reports (this Mac or a simulator on it)"),
      device: nonEmpty("device").optional().describe("Device name or UDID (from list_devices), with `device_report`"),
      device_report: nonEmpty("device_report").optional().describe("Report path from list_device_crash_reports, with `device`"),
      archive: nonEmpty("archive")
        .optional()
        .describe(
          "Absolute path to a .logarchive to read instead of the live log (required for device reports)",
        ),
      before_seconds: z.number().int().min(0).max(3600).default(60).describe("How far before the crash to read"),
      after_seconds: z.number().int().min(0).max(600).default(5).describe("How far after the crash to read"),
      scope: z
        .enum(SCOPES)
        .default("process")
        .describe(
          "'process' (default): that process name, any pid. 'pid': only the crashed instance. 'related': also other processes' lines naming it as a word " +
            "(launchd, ReportCrash; try this when the process logged nothing). 'all': every process (narrow with message_type).",
        ),
      level: z.enum(["default", "info", "debug"]).default("info").describe("Include info (default) or also debug messages"),
      message_type: z
        .array(z.enum(MESSAGE_TYPES))
        .optional()
        .describe("Only these types, e.g. ['error','fault']"),
      subsystem: z.string().optional().describe("Only this subsystem"),
      message_contains: z.string().optional().describe("Only messages containing this (case-insensitive)"),
      exclude: excludeSchema.optional().describe("Leave out these processes, subsystems, categories, libraries or message substrings"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(5000)
        .default(300)
        .describe("Max entries returned; when more match, the ones closest to the crash are kept"),
      ...collapseShape,
      dsym_paths: z
        .array(nonEmpty("a dsym_paths entry"))
        .optional()
        .describe("Extra places to find dSYMs for the top frames (Spotlight is searched too)"),
    },
  },
  async (a) => {
    try {
      ensureMac();
      const fromDevice = a.device !== undefined || a.device_report !== undefined;
      if (fromDevice && a.crash_report !== undefined) throw new Error("Give either `crash_report` (a Mac report) or `device` + `device_report`, not both");
      if (!fromDevice && a.crash_report === undefined) {
        throw new Error("Give `crash_report` (name from list_crash_reports) or `device` + `device_report` (path from list_device_crash_reports)");
      }
      if (fromDevice && (a.device === undefined || a.device_report === undefined)) throw new Error("A device report needs both `device` and `device_report`");
      if (fromDevice && a.archive === undefined) {
        throw new Error(
          "A device's past log can only be read from a .logarchive. First run log_collect with " +
            `{"device": ${JSON.stringify(a.device)}, "output": "/absolute/path/device.logarchive"} (it takes minutes and can be hundreds of MB, ` +
            "and only covers what the device still holds, so collect soon after the crash), then call logs_around_crash again with `archive` set to that path.",
        );
      }
      if (a.archive !== undefined) {
        if (!path.isAbsolute(a.archive)) throw new Error("archive must be an absolute path");
        const st = await fs.stat(a.archive).catch(() => undefined);
        if (!st?.isDirectory()) throw new Error(`No .logarchive at ${a.archive}. Make one with log_collect (with \`device\` for a device's log).`);
      }

      let raw: string;
      let reportLabel: string;
      if (a.device !== undefined && a.device_report !== undefined) {
        raw = await readDeviceCrashLog(a.device, a.device_report);
        reportLabel = `${a.device}: ${a.device_report}`;
      } else {
        const m = await findReport(a.crash_report ?? "");
        raw = await fs.readFile(path.join(m.dir, m.name), "utf8");
        reportLabel = path.join(m.dir, m.name);
      }
      // Symbolicate first so crashed_thread_top_frames shows function names for the user's own code.
      const sym = await symbolicateIps(raw, { dsymPaths: a.dsym_paths, spotlight: true });
      const crash = parseCrashReport(sym.text);

      const filters: Filters = { message_type: a.message_type, subsystem: a.subsystem, message_contains: a.message_contains, exclude: a.exclude };
      if (a.scope === "process") {
        if (!crash.process) {
          throw new Error(
            crash.pid === undefined
              ? "This report names no process or pid (it isn't about one process), so there is no process log to show; use scope 'all' for everything logged at that time"
              : "The report names no process; use scope 'pid' or 'all'",
          );
        }
        filters.process = crash.process;
      } else if (a.scope === "related") {
        if (!crash.process) {
          throw new Error(crash.pid === undefined ? "The report names no process or pid; use scope 'all'" : "The report names no process; use scope 'pid' or 'all'");
        }
        filters.predicate = relatedPredicate(crash.process);
      } else if (a.scope === "pid") {
        if (crash.pid === undefined) {
          throw new Error(crash.process ? "The report gives no pid; use scope 'process' or 'all'" : "The report names no process or pid; use scope 'all'");
        }
        filters.pid = crash.pid;
      }
      const pred = buildPredicate(filters);

      // The crash instant, or for a report covering an interval (.diag), the whole interval (its end when it is long).
      const crashEnd = crash.end_ms ?? crash.time_ms;
      const spanStart = crashEnd - crash.time_ms <= MAX_SPAN_MS ? crash.time_ms : crashEnd;
      const fromMs = spanStart - a.before_seconds * 1000;
      const toMs = crashEnd + a.after_seconds * 1000;
      // `log` takes whole seconds only: floor the start, ceil the end, and drop what falls outside the exact window.
      // Use the report's own UTC offset.
      const offset = crash.offset_min ?? -new Date(crash.time_ms).getTimezoneOffset();
      const start = logTime(Math.floor(fromMs / 1000) * 1000, offset);
      const end = logTime(Math.ceil(toMs / 1000) * 1000, offset);

      const args = ["show"];
      if (a.archive !== undefined) args.push(a.archive);
      args.push("--style", "ndjson", ...levelFlags(a.level), "--start", start, "--end", end);
      if (pred) args.push("--predicate", pred);

      // A simulator's crash is in that simulator's own log store (unless an archive is given), never this Mac's:
      // the Mac's own process of the same name (tccd, routined, ...) is a different process.
      const inSim = crash.simulator_detected_by !== undefined;
      const udid = crash.simulator_udid;
      const procName = crash.process ? ` (this Mac's own ${crash.process} is a different process)` : "";
      let simName: string | undefined;
      if (inSim && udid !== undefined) {
        let state = "no longer on this Mac";
        try {
          const s = (await listSimulators()).find((x) => x.udid.toUpperCase() === udid.toUpperCase());
          if (s) [simName, state] = [s.name, s.state];
        } catch (e) {
          // With an archive the simulator's name is only nice to have.
          if (a.archive === undefined) {
            throw new Error(`This crash happened in simulator ${udid}, but simulators can't be listed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        if (a.archive === undefined && state !== "Booted") {
          throw new Error(
            `This crash happened in simulator ${udid}, whose log can only be read while it is booted (${simName ? `${simName}: ` : ""}${state}). ` +
              `Its log is not this Mac's${procName}. Boot it (xcrun simctl boot ${udid}, or open it in Simulator.app; ` +
              "its log keeps entries from before it shut down) and call again, or pass an `archive` that covers the crash time.",
          );
        }
      } else if (inSim && a.archive === undefined) {
        throw new Error(
          `This crash happened inside a simulator (${SIM_DETECTION.runtime_path}), so its log is that simulator's, not this Mac's${procName}. ` +
            "Find the simulator with list_devices {booted_simulators_only: false}, then read its log with log_show {simulator, start, end, process} " +
            `around ${crash.time_text} (it must be booted), or pass an \`archive\` that covers the crash time.`,
        );
      }
      const sim = a.archive === undefined ? udid : undefined;
      const makeCmd = async (logArgs: string[]): Promise<LogCommand> => {
        if (a.archive !== undefined) return { ...(await logCommand(undefined, logArgs)), source: a.archive };
        if (!sim) return logCommand(undefined, logArgs);
        try {
          return await logCommand(sim, logArgs);
        } catch (e) {
          const why = e instanceof Error ? e.message : String(e);
          throw new Error(
            `This crash happened in simulator ${sim}, whose log can only be read while it is booted (${why}). ` +
              `Boot it (xcrun simctl boot ${sim}, or open it in Simulator.app) and call again, or pass an \`archive\` that covers the crash time.`,
          );
        }
      };
      const cmd = await makeCmd(args);
      const logName = a.archive !== undefined ? "The archive" : sim ? "The simulator's log" : "The log";

      // Keep the entries closest to the crash: the last ones before it and the first ones after it.
      const before: Entry[] = [];
      const after: Entry[] = [];
      let beforeTotal = 0;
      let afterTotal = 0;
      const r = await runLogEntries(cmd, {
        keepLast: 0,
        timeoutMs: 120_000,
        detail: false,
        observe: (e) => {
          const t = entryTimeMs(e.time);
          if (t !== undefined && (t < fromMs || t > toMs)) return;
          if (t !== undefined && t > crashEnd) {
            afterTotal++;
            if (after.length < a.limit) after.push(e);
          } else {
            beforeTotal++;
            before.push(e);
            if (before.length > a.limit * 2) before.splice(0, before.length - a.limit);
          }
        },
      });
      // At least 1/5 of the room (1 entry minimum when limit >= 2) goes to after-crash entries when there are any.
      const afterRoom = a.limit >= 2 ? Math.max(1, Math.floor(a.limit / 5)) : 0;
      const afterKeep = Math.min(after.length, Math.max(a.limit - Math.min(before.length, a.limit), afterRoom));
      const beforeKeep = Math.min(before.length, a.limit - afterKeep);
      const beforeOut = beforeKeep > 0 ? before.slice(-beforeKeep) : [];
      const afterOut = after.slice(0, afterKeep);

      const matched = beforeTotal + afterTotal;
      const notes: string[] = [];
      if (r.timedOut) notes.push("log show hit the 120s limit; results are partial. Lower before_seconds or narrow with message_type.");
      if (beforeOut.length < beforeTotal) notes.push(`${beforeTotal - beforeOut.length} earlier before-crash entries left out (limit ${a.limit}); lower before_seconds or raise limit.`);
      if (afterOut.length < afterTotal) notes.push(`${afterTotal - afterOut.length} later after-crash entries left out (limit ${a.limit}).`);
      if (matched === 0) {
        // Is there any log at all at the crash time, or has it rotated out / is it outside the archive?
        const probeArgs = ["show"];
        if (a.archive !== undefined) probeArgs.push(a.archive);
        probeArgs.push("--style", "ndjson", "--info", "--start", logTime(Math.floor(crashEnd / 1000) * 1000 - 5000, offset));
        probeArgs.push("--end", logTime(Math.ceil(crashEnd / 1000) * 1000 + 5000, offset));
        // A normal live log holds thousands of entries in 10 s; far fewer means most of it is gone.
        const PROBE = 100;
        const probe = await runLogEntries(await makeCmd(probeArgs), { stopAfter: PROBE, timeoutMs: 30_000, detail: false }).catch(() => undefined);
        if (probe && probe.total === 0) {
          notes.push(
            a.archive !== undefined
              ? "The archive has no entries at all within 5 s of the crash: it doesn't cover that moment (collect a new archive soon after a crash)."
              : `${logName} has no entries at all within 5 s of the crash: it has rotated out` +
                  (sim ? ", or the simulator was erased since" : " (the Mac keeps only days of log, less at info level), or nothing was logging then") +
                  ".",
          );
        } else if (probe && probe.total < PROBE) {
          notes.push(
            `Across all processes the log holds only ${probe.total} entries within 5 s of the crash, so most of it has rotated out` +
              (a.archive !== undefined ? " of this archive" : sim ? " of the simulator's log" : " (the Mac keeps only days of log, less at info level)") +
              "; what's left is usually only long-lived fault/error data.",
          );
        } else if (probe) {
          notes.push(
            `${logName} does cover the crash time, but nothing matched. ` +
              (a.subsystem || a.message_contains || a.exclude
                ? "Loosen subsystem, message_contains or exclude, or try level 'debug'."
                : a.scope === "all"
                ? "Loosen message_type or try level 'debug'."
                : a.scope === "related"
                  ? "Nothing from the process or naming it was logged then: try scope 'all' (narrow with message_type) or level 'debug'."
                  : "The process may have logged nothing itself: try scope 'related' (other processes' lines about it) or 'all', or level 'debug'."),
          );
        }
      }

      if (crash.end_ms !== undefined && crash.end_time !== undefined) {
        notes.push(
          spanStart === crash.time_ms
            ? `The report covers ${crash.time_text} to ${crash.end_time}; the window spans all of it, and entries up to its end count as before the crash.`
            : `The report covers ${Math.round((crash.end_ms - crash.time_ms) / 60_000)} minutes (${crash.time_text} to ${crash.end_time}), too long to read whole; ` +
                "the window is around its end, when the report was made. Use log_show with start/end for earlier parts.",
        );
      }
      const beforeList = collapseRepeats(beforeOut, a.collapse);
      const afterList = collapseRepeats(afterOut, a.collapse);
      const symbolication = describeSymbolication(sym);
      const result = {
        report: reportLabel,
        crash: {
          process: crash.process ?? null,
          pid: crash.pid ?? null,
          time: crash.time_text,
          ...(crash.launched ? { launched: crash.launched } : {}),
          ...(crash.exception_type ? { exception_type: crash.exception_type } : {}),
          ...(crash.exception_subtype ? { exception_subtype: crash.exception_subtype } : {}),
          ...(crash.exception_message ? { exception_message: crash.exception_message } : {}),
          ...(crash.termination_reason ? { termination_reason: crash.termination_reason } : {}),
          ...(crash.event ? { event: crash.event } : {}),
          ...(crash.end_time ? { end_time: crash.end_time } : {}),
          ...(crash.crashed_thread ? { crashed_thread: crash.crashed_thread } : {}),
          ...(crash.crashed_thread_top_frames.length ? { crashed_thread_top_frames: crash.crashed_thread_top_frames } : {}),
          ...(crash.path ? { path: crash.path } : {}),
          ...(crash.coalition ? { coalition: crash.coalition } : {}),
          ...(crash.simulator_udid ? { simulator: crash.simulator_udid } : {}),
          ...(simName ? { simulator_name: simName } : {}),
          ...(crash.simulator_detected_by ? { simulator_detected_by: SIM_DETECTION[crash.simulator_detected_by] } : {}),
          ...(crash.bug_type ? { bug_type: crash.bug_type } : {}),
        },
        ...(symbolication ? { symbolication } : {}),
        source: cmd.source,
        window: { start: preciseTime(fromMs, offset), end: preciseTime(toMs, offset), before_seconds: a.before_seconds, after_seconds: a.after_seconds },
        scope: a.scope,
        predicate: pred ?? null,
        total_matched: matched,
        ...(r.hidden ? { hidden_own_entries: r.hidden } : {}),
        before_crash_matched: beforeTotal,
        after_crash_matched: afterTotal,
        ...(notes.length ? { notes } : {}),
      };
      // Too large for the client: keep the entries closest to the crash on both sides.
      const how = "Lower `limit`, before_seconds or after_seconds, or narrow with message_type, subsystem or message_contains.";
      const [nb, na] = fitEntries(result, [{ entries: beforeList, keep: "last" }, { entries: afterList, keep: "first" }], how);
      const kept = nb ? beforeList.slice(-nb) : [];
      return ok({
        ...result,
        ...trimmedNote(beforeList.length - nb + afterList.length - na, how),
        // One array, oldest first: entries[crash_index] is the first one after the crash.
        crash_index: kept.length,
        entries: [...kept, ...afterList.slice(0, na)],
      });
    } catch (e) {
      return fail(e);
    }
  },
);
