/** Running `log` / `pymobiledevice3` / `idevicesyslog` and streaming entries out of them. */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";
import { ownChild, ownChildren, track } from "./children.js";
import { Entry, entryTimeMs, parseLine, TRUNCATED } from "./entries.js";
import { buildPredicate, Filters, q, resolveFilters } from "./filters.js";
import { LOG_BIN, MAX_MSG_CHARS } from "./config.js";
import { resolveDeviceBackend, syslogCommand, SyslogParser } from "./idevice.js";
import { entryMatcher } from "./match.js";
import { parsePmd3Line, PMD3_ENV, pmd3Failure, pmd3LiveArgs } from "./pmd3.js";
import { resolveBootedSimulator, simulatorLogCommand } from "./devicectl.js";
import { z } from "zod";

// What `log` logs about itself when it starts: "log run noninteractively, parent: 123 (node), args: '/usr/bin/log' 'show' ...".
const LOG_SELF_LINE = /^log run noninteractively, parent: \d+ \([^)]*\), args: '[^']*' (.*)$/s;

/**
 * Numbers a helper daemon's message ties to a process: "pid 12", "PID: 12", "pid=12", "clientPID=12",
 * "pidinfo (12)", "client 12", "client death for 12", "Client connected: [12]" (group 1), and
 * "<name>[12]" (group 2) or "<name> (12)" (group 3), which count only when <name> is the process's own.
 */
const PID_REF = /(?:\b(?:client)?pid(?:info)?\s*[:=(]?\s*|\bclient(?: death for| connected:)?\s*\[?)(\d+)\b|\[(\d+)[\]. ]| \((\d+)\)/gi;
const NAME_BEFORE = /([\w.+-]+)$/;

/** True when a line from another process (a helper daemon) names one of our children by pid while it ran. */
function namesOwnChild(message: string, timeMs: number): boolean {
  for (const m of message.matchAll(PID_REF)) {
    const c = ownChild(Number(m[1] ?? m[2] ?? m[3]), timeMs);
    if (!c) continue;
    if (m[1] !== undefined) return true;
    const name = NAME_BEFORE.exec(message.slice(Math.max(0, m.index - 64), m.index))?.[1];
    // "...peer[12]" is how XPC names a client connection.
    if (name && (c.names.includes(name) || name === "peer" || name.endsWith(".peer"))) return true;
  }
  return false;
}

/**
 * True for an entry this server caused: logged by a process it started (same pid, at a time that
 * process was running, whatever name it has after exec, e.g. xcrun -> devicectl), by a helper daemon
 * naming such a process by pid (see PID_REF), or, for `log` run inside a simulator (a pid we don't
 * know), `log`'s own "log run noninteractively ... args:" line carrying exactly the arguments we
 * passed it. In an archive (perhaps from another device, whose pids mean nothing here) only lines
 * whose pid and process name both match one of ours count.
 */
export function isOwnEntry(e: Entry, fromArchive = false): boolean {
  const t = entryTimeMs(e.time);
  if (t !== undefined) {
    const c = ownChild(e.pid, t);
    if (c && (!fromArchive || c.names.includes(e.process))) return true;
    if (!fromArchive && namesOwnChild(e.message, t)) return true;
  }
  if (e.process !== "log") return false;
  const m = LOG_SELF_LINE.exec(e.message);
  if (!m) return false;
  const truncated = m[1].endsWith(TRUNCATED);
  const rest = truncated ? m[1].slice(0, -TRUNCATED.length) : m[1];
  for (const o of ownChildren()) {
    // Only wrapped runs (xcrun simctl spawn <udid> log ...); a direct `log` child is matched by pid above.
    const i = o.args.indexOf("log", 1);
    if (o.name === "log" || i < 0) continue;
    const tail = o.args
      .slice(i + 1)
      .map((a) => `'${a}'`)
      .join(" ");
    if (truncated ? tail.startsWith(rest) : tail === rest) return true;
  }
  return false;
}

/**
 * Feed a child's stdout through the ndjson parser, one entry at a time. Entries this server caused
 * (see isOwnEntry) are left out of `log` output and counted through `hidden`.
 */
export function onEntries(
  child: ChildProcess,
  cmd: LogCommand,
  detail: boolean,
  take: (e: Entry) => void,
  hidden?: () => void,
): () => void {
  let buf = "";
  // Decode across chunks, so a multi-byte UTF-8 character split between two chunks stays whole.
  const decoder = new StringDecoder("utf8");
  // `log show <archive> ...` (only on this Mac): the archive path comes right after the verb.
  const fromArchive = cmd.args[0] === "show" && cmd.args.length > 1 && !cmd.args[1].startsWith("-");
  const keep = (e: Entry) => {
    if (cmd.filter && !cmd.filter(e)) return;
    // Device lines carry the device's pids, which say nothing about processes on this Mac.
    if (cmd.format === "ndjson" && isOwnEntry(e, fromArchive)) hidden?.();
    else take(e);
  };
  const syslog = cmd.format === "syslog" ? new SyslogParser(keep, MAX_MSG_CHARS) : null;
  const line = (l: string) => {
    if (syslog) return syslog.line(l);
    const e = cmd.format === "pmd3" ? parsePmd3Line(l, detail, MAX_MSG_CHARS) : parseLine(l, detail);
    if (e) keep(e);
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    const text = decoder.write(chunk);
    buf += text;
    if (!text.includes("\n")) return;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const l of lines) line(l);
  });
  // Flush whatever is left once the process ends.
  return () => {
    buf += decoder.end();
    if (buf) line(buf);
    buf = "";
    syslog?.flush();
  };
}

/**
 * Drop the oldest items so at most `max` remain; returns how many were dropped. By default it
 * lets the array overshoot a little first, so it doesn't splice on every push.
 */
export function trimTo<T>(arr: T[], max: number, exact = false): number {
  if (arr.length <= (exact ? max : max + Math.max(64, max >> 2))) return 0;
  const drop = arr.length - max;
  arr.splice(0, drop);
  return drop;
}

/**
 * Run `log` and parse ndjson as it arrives, so output is never buffered whole.
 * Keeps the last `keepLast` entries (or stops after `stopAfter`), counting all matches.
 */
export interface LogCommand {
  bin: string;
  args: string[];
  /** e.g. "this Mac", "simulator <UDID>", "device <name> (<UDID>)" */
  source: string;
  /** "show" / "stream", for error messages */
  verb: string;
  /** ndjson from `log`, JSON lines from pymobiledevice3, or text lines from idevicesyslog */
  format: "ndjson" | "pmd3" | "syslog";
  /** Extra environment for the process */
  env?: Record<string, string>;
  /** Filters applied here when the source can't filter (devices) */
  filter?: (e: Entry) => boolean;
}

/** Where `log` runs: this Mac, or inside a booted simulator via `simctl spawn`. */
export async function logCommand(simulator: string | undefined, args: string[]): Promise<LogCommand> {
  const verb = args[0];
  if (simulator === undefined) return { bin: LOG_BIN, args, source: "this Mac", verb, format: "ndjson" };
  const udid = await resolveBootedSimulator(simulator);
  const c = simulatorLogCommand(udid);
  return { bin: c.bin, args: [...c.prefix, ...args], source: `simulator ${udid}`, verb, format: "ndjson" };
}

export function runLogEntries(
  cmd: LogCommand,
  opts: {
    keepLast?: number;
    stopAfter?: number;
    timeoutMs: number;
    detail: boolean;
    /** Sees every matching entry, including ones not kept (e.g. for summaries with keepLast: 0). */
    observe?: (e: Entry) => void;
  },
): Promise<{ entries: Entry[]; total: number; timedOut: boolean; hidden: number }> {
  const args = cmd.args;
  return new Promise((resolve, reject) => {
    let got: Entry[] = [];
    let total = 0;
    let hidden = 0;
    let stderr = "";
    let stopped = false;
    let timedOut = false;
    const child = track(spawn(cmd.bin, args, { stdio: ["ignore", "pipe", "pipe"], env: spawnEnv(cmd) }));
    const stop = () => {
      if (!stopped) {
        stopped = true;
        child.kill("SIGINT");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    const flush = onEntries(child, cmd, opts.detail, (e) => {
      if (stopped && opts.stopAfter !== undefined) return;
      total++;
      opts.observe?.(e);
      if (opts.keepLast === 0) return;
      got.push(e);
      if (opts.keepLast !== undefined) trimTo(got, opts.keepLast);
      if (opts.stopAfter !== undefined && got.length >= opts.stopAfter) stop();
    }, () => hidden++);
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      flush();
      if (opts.keepLast !== undefined && got.length > opts.keepLast) got = opts.keepLast === 0 ? [] : got.slice(-opts.keepLast);
      if (total === 0 && !stopped && code !== 0) {
        reject(new Error(`log ${cmd.verb} failed (${cmd.source}): ${explainLogFailure(stderr).trim() || `exit code ${code}`}`));
      } else resolve({ entries: got, total, timedOut, hidden });
    });
  });
}

const PREDICATE_HELP =
  "Simpler: the structured filters (process, subsystem, category, library, message_contains, message_type, exclude). " +
  'Predicate basics: quote strings with double quotes; ==, CONTAINS[c], BEGINSWITH, ENDSWITH; AND, OR, NOT; ' +
  "fields eventMessage, process, processID, subsystem, category, senderImagePath, messageType (e.g. messageType == error).";

const KNOWN_WORDS = new Set(["AND", "OR", "NOT", "CONTAINS", "BEGINSWITH", "ENDSWITH", "LIKE", "MATCHES", "IN", "BETWEEN", "ANY", "ALL", "SOME", "NONE", "TRUEPREDICATE", "FALSEPREDICATE", "TRUE", "FALSE", "YES", "NO", "NULL", "NIL", "SELF"]);

/** What is visibly wrong with a predicate `log` couldn't parse (it doesn't say where). */
function predicateProblems(pred: string): string[] {
  const out: string[] = [];
  if (pred.trim() === "") return ["it is empty"];
  let depth = 0;
  let quote: string | undefined;
  let outside = "";
  for (const ch of pred) {
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    // A quoted string stands in as one value.
    outside += quote ? " v " : ch;
  }
  if (quote) out.push(`a ${quote === '"' ? "double" : "single"} quote isn't closed`);
  else if (depth !== 0) out.push("the parentheses don't balance");
  const unknown = (outside.match(/\b[A-Z]{2,}\b/g) ?? []).filter((w) => !KNOWN_WORDS.has(w));
  if (unknown.length) out.push(`not a predicate keyword: ${[...new Set(unknown)].join(", ")}`);
  if (!quote && /(?:\b(?:AND|OR|NOT)|==|!=|[<>=&|])[\s)]*$/i.test(outside)) out.push("it ends with an operator");
  return out;
}

/**
 * `log`'s stderr, with advice added for a predicate it rejected: what it read as a field name, or
 * what looks wrong in the predicate, plus the structured filters and the syntax basics. Anything
 * else comes back unchanged.
 */
export function explainLogFailure(stderr: string): string {
  const s = stderr.trim();
  // pymobiledevice3's own log lines or a Python traceback: keep just what went wrong.
  if (/ pymobiledevice3[\w.]*\[\d+\] (ERROR|CRITICAL) /.test(s) || s.startsWith("Traceback (most recent call last)")) return pmd3Failure(s);
  const field = /no such field: (.+)/.exec(s);
  if (field && /invalid predicate/i.test(s)) {
    return `${s.replace(/\s*\n\s*/g, " ")}. ${q(field[1])} was read as a field name: quote string values ("..."), or check the field's spelling. ${PREDICATE_HELP}`;
  }
  if (!/(bad|invalid) predicate/i.test(s)) return stderr;
  // "log: Bad predicate (Unable to parse the format string "<pred>"): <pred>"
  const pred = /format string "([\s\S]*?)"\): /.exec(s)?.[1] ?? /format string "([\s\S]*)"$/.exec(s)?.[1];
  const problems = pred === undefined ? [] : predicateProblems(pred);
  return `${s}.${problems.length ? ` Problem: ${problems.join("; ")}.` : ""} ${PREDICATE_HELP}`;
}

/**
 * Refuse an `archive` that isn't there: `log show <missing path>` prints "Log file not found" but
 * exits 0, which would look like an archive with nothing in it. A .logarchive is a folder; given a
 * file, `log` only prints its usage text.
 */
export async function checkArchive(archive: string): Promise<void> {
  if (!path.isAbsolute(archive)) throw new Error("archive must be an absolute path");
  const st = await fs.stat(archive).catch(() => undefined);
  if (!st) throw new Error(`No .logarchive at ${archive}. Make one with log_collect (with \`device\` for a device's log).`);
  if (!st.isDirectory()) {
    throw new Error(`${archive} is not a .logarchive folder (a file can't be read as one). For a text log file use read_log_file; make an archive with log_collect.`);
  }
}

/** The environment to start `cmd` with (undefined: this server's own). */
export function spawnEnv(cmd: LogCommand): NodeJS.ProcessEnv | undefined {
  return cmd.env ? { ...process.env, ...cmd.env } : undefined;
}

export function levelFlags(level: string): string[] {
  return level === "debug" ? ["--info", "--debug"] : level === "info" ? ["--info"] : [];
}

export function ensureMac() {
  if (process.platform !== "darwin" && !process.env.CONSOLE_MCP_LOG_BIN) {
    throw new Error("console-mcp needs macOS (/usr/bin/log). Set CONSOLE_MCP_LOG_BIN to override for testing.");
  }
}

export function runLog(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    track(
      execFile(LOG_BIN, args, { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
        if (err && !stdout) {
          reject(new Error(`log ${args[0]} failed: ${explainLogFailure(stderr ?? "").trim() || err.message}`));
        } else resolve(stdout);
      }),
    );
  });
}

export type StreamInput = Filters & {
  saved_search?: string;
  simulator?: string;
  device?: string;
  level: "default" | "info" | "debug";
  signposts: boolean;
  detail: boolean;
};

export const DEVICE_UNSUPPORTED: (keyof Filters)[] = ["subsystem", "category", "thread_id", "activity_id", "predicate"];
/** What a device stream through pymobiledevice3 can't filter on: its entries have no activity IDs, and only `log` evaluates predicates. */
export const PMD3_UNSUPPORTED: (keyof Filters)[] = ["activity_id", "predicate"];

/** idevicesyslog has no predicates, so device filters run here on each entry. */
export function deviceFilter(f: Filters, level: StreamInput["level"]): (e: Entry) => boolean {
  const lc = (s: string | undefined) => (s ?? "").toLowerCase();
  // An empty list means no type filter, as in buildPredicate().
  const types = f.message_type?.length ? f.message_type.map((t) => (t === "default" ? "Default" : t[0].toUpperCase() + t.slice(1))) : undefined;
  // An empty string in an exclude list excludes nothing, as with `NOT eventMessage CONTAINS[c] ""` in `log`.
  const nonEmpty = (l: string[] | undefined) => l?.filter((v) => v !== "");
  const exProcess = nonEmpty(f.exclude?.process);
  const exLibrary = nonEmpty(f.exclude?.library)?.map(lc);
  const exMessage = nonEmpty(f.exclude?.message_contains)?.map(lc);
  return (e) => {
    if (level === "default" && (e.type === "Info" || e.type === "Debug")) return false;
    if (level === "info" && e.type === "Debug") return false;
    if (types && !types.includes(e.type)) return false;
    if (f.process && e.process !== f.process) return false;
    if (f.pid !== undefined && e.pid !== f.pid) return false;
    if (f.library && lc(e.sender) !== lc(f.library)) return false;
    if (f.message_contains && !lc(e.message).includes(lc(f.message_contains))) return false;
    if (exProcess?.includes(e.process)) return false;
    if (exLibrary?.includes(lc(e.sender))) return false;
    if (exMessage?.some((m) => lc(e.message).includes(m))) return false;
    return true;
  };
}

/** Said in both device backends' errors: no device stream evaluates a raw NSPredicate. */
const NO_DEVICE_PREDICATE = "`predicate` works on neither device backend (only `log` evaluates it).";

export async function streamCommand(a: StreamInput): Promise<{ cmd: LogCommand; pred?: string; filters: Filters }> {
  const filters = await resolveFilters(a);
  if (a.device !== undefined) {
    if (a.device === "") throw new Error("device must not be empty: give a name or UDID from list_devices");
    if (a.simulator !== undefined) throw new Error("Use either `device` or `simulator`, not both");
    // Empty strings and empty lists are no filter (as in buildPredicate), so they don't count as unsupported.
    const isSet = (v: unknown) => v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0);
    const b = await resolveDeviceBackend(a.device);
    if (b.kind === "pymobiledevice3") {
      const bad: string[] = PMD3_UNSUPPORTED.filter((k) => isSet(filters[k]));
      if (a.signposts) bad.push("signposts");
      if (bad.length) {
        throw new Error(
          `A device's live log (via pymobiledevice3) has no ${bad.join(", ")}. Supported: process, pid, subsystem, category, library, message_contains, message_type, thread_id (with detail), level, exclude, detail. ` +
            NO_DEVICE_PREDICATE +
            " For full structured device logs, use log_collect with `device` and then log_show with `archive`.",
        );
      }
      if (filters.thread_id !== undefined && !a.detail) throw new Error("thread_id on a device stream needs `detail: true`");
      return {
        cmd: {
          bin: b.bin,
          args: pmd3LiveArgs(b, a.level),
          env: PMD3_ENV,
          source: `device ${b.name ?? a.device} (${b.udid}, pymobiledevice3${b.native ? " via Xcode's connection" : " via usbmuxd"})`,
          verb: "stream",
          format: "pmd3",
          filter: entryMatcher(filters, a.level),
        },
        // The filters applied here, as the predicate `log` would use (valid in log_show).
        pred: buildPredicate(filters),
        filters,
      };
    }
    const bad: string[] = DEVICE_UNSUPPORTED.filter((k) => isSet(filters[k]));
    if (isSet(filters.exclude?.subsystem) || isSet(filters.exclude?.category)) bad.push("exclude.subsystem/category");
    if (a.detail) bad.push("detail");
    if (a.signposts) bad.push("signposts");
    if (bad.length) {
      throw new Error(
        `A device's live log (via idevicesyslog) has no ${bad.join(", ")}. Supported: process, pid, library, message_contains, message_type, level, exclude (process/library/message_contains). ` +
          NO_DEVICE_PREDICATE +
          " Install pymobiledevice3 (`pipx install pymobiledevice3`) for subsystem, category and details, or use log_collect with `device` and then log_show with `archive`.",
      );
    }
    const t = b;
    const c = await syslogCommand(t);
    return {
      cmd: {
        ...c,
        source: `device ${t.name ?? a.device} (${t.udid}${t.network ? ", Wi-Fi" : ", USB"})`,
        verb: "stream",
        format: "syslog",
        filter: deviceFilter(filters, a.level),
      },
      pred: buildPredicate(filters),
      filters,
    };
  }
  const args = ["stream", "--style", "ndjson", "--level", a.level];
  if (a.signposts) args.push("--signpost");
  const pred = buildPredicate(filters);
  if (pred) args.push("--predicate", pred);
  return { cmd: await logCommand(a.simulator, args), pred, filters };
}

/** Basenames of the processes running on this Mac (simulator apps included), or undefined if `ps` fails. */
function runningProcessNames(): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    track(
      execFile("/bin/ps", ["-axo", "comm="], { maxBuffer: 4 * 1024 * 1024, timeout: 5000 }, (err, stdout) => {
        if (err) return resolve(undefined);
        resolve([...new Set(stdout.split("\n").map((l) => path.basename(l.trim())).filter((n) => n !== ""))]);
      }),
    );
  });
}

/** Edit distance between two short strings, giving up (returning max + 1) once it passes `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Up to 5 running process names close to `name` (case-insensitive: same, prefix, substring either way, or a typo away). */
export function closeNames(name: string, running: string[]): string[] {
  const n = name.toLowerCase();
  const rank = (r: string): number => {
    const l = r.toLowerCase();
    if (l === n) return 0;
    if (l.startsWith(n) || n.startsWith(l)) return l.length >= 3 ? 1 : 9;
    if (l.includes(n) || (l.length >= 4 && n.includes(l))) return 2;
    // A typo or two: 1 edit for short names, 2 from 8 characters.
    if (n.length >= 4 && editDistance(l, n, n.length >= 8 ? 2 : 1) <= (n.length >= 8 ? 2 : 1)) return 3;
    return 9;
  };
  return running
    .map((r) => ({ r, k: rank(r) }))
    .filter((x) => x.k < 9 && x.r !== name)
    .sort((x, y) => x.k - y.k || x.r.length - y.r.length)
    .slice(0, 5)
    .map((x) => x.r);
}

/** Where the searched entries come from; only this Mac's own log can be compared with its running processes. */
export type HintSource = "mac" | "simulator" | "device" | "archive";

/**
 * Names to compare a `process` filter with on this Mac: the running processes, plus "kernel",
 * which logs as "kernel" though `ps` shows it as kernel_task.
 */
async function macProcessNames(): Promise<string[] | undefined> {
  const running = await runningProcessNames();
  return running && !running.includes("kernel") ? [...running, "kernel"] : running;
}

/**
 * A short explanation for an empty result: exact process names, close running names (this Mac's log
 * only), type/level filters, time range.
 */
export async function noEntriesHint(
  f: Filters,
  o: { level: string; range: string; source: HintSource },
): Promise<string> {
  const parts: string[] = [];
  if (f.process) {
    const running = o.source === "mac" ? await macProcessNames() : undefined;
    if (running?.includes(f.process)) parts.push(`${q(f.process)} is running on this Mac but logged nothing matching.`);
    else {
      let s = "`process` must match the process name exactly (case-sensitive).";
      if (running) {
        const close = closeNames(f.process, running);
        s += close.length ? ` Running with similar names: ${close.join(", ")}.` : " No running process has a similar name.";
      }
      parts.push(s);
    }
  }
  const types = f.message_type?.length ? f.message_type : undefined;
  if (types) parts.push(`message_type limits it to ${types.join("/")}.`);
  // The level only matters when Info/Debug entries could match the type filter.
  const wants = (t: "info" | "debug") => !types || types.includes(t);
  if (o.level === "default" && (wants("info") || wants("debug"))) parts.push(`Info and Debug entries need level "info"/"debug".`);
  else if (o.level === "info" && wants("debug")) parts.push(`Debug entries need level "debug".`);
  parts.push(o.range);
  return parts.join(" ");
}

export const deviceStreamShape = {
  device: z
    .string()
    .min(1, "device must not be empty: give a name or UDID from list_devices")
    .optional()
    .describe(
      "Stream a paired iPhone/iPad (name or UDID from list_devices). With pymobiledevice3 installed, entries have subsystem, category and details; through idevicesyslog they don't, and times are device-local. No `predicate` on devices.",
    ),
};
