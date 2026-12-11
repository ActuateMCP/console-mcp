/**
 * Live logs and log archives from connected iPhones/iPads through pymobiledevice3
 * (`pipx install pymobiledevice3`), when it is installed. It is run as a separate program.
 *
 * Its `--native` route reuses the tunnel Xcode's CoreDevice already keeps to the device, so it
 * needs neither root nor usbmuxd; its entries carry subsystem, category and the sender library.
 */
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { track } from "./children.js";
import { type Details, type Entry, isObj, num, str, TRUNCATED } from "./entries.js";

const NAME = "pymobiledevice3";

/** Where pymobiledevice3 is looked for when CONSOLE_MCP_PMD3 is unset: PATH, Homebrew, and pipx's ~/.local/bin. */
function searchDirs(): string[] {
  const fromPath = (process.env.PATH ?? "").split(":").filter((d) => path.isAbsolute(d));
  return [...new Set([...fromPath, "/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".local/bin")])];
}

async function executable(p: string): Promise<boolean> {
  try {
    await fs.access(p, fs.constants.X_OK);
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

/**
 * The pymobiledevice3 program to use, or undefined when it isn't installed or is turned off.
 * CONSOLE_MCP_PMD3 may name the program (an absolute path), or be "off" to always use idevicesyslog.
 */
export async function findPmd3(): Promise<string | undefined> {
  const set = process.env.CONSOLE_MCP_PMD3?.trim();
  if (set === "off") return undefined;
  if (set) {
    if (!path.isAbsolute(set)) throw new Error(`CONSOLE_MCP_PMD3 must be an absolute path or "off", not "${set}"`);
    if (!(await executable(set))) throw new Error(`CONSOLE_MCP_PMD3 is ${set}, which is not an executable file`);
    return set;
  }
  for (const d of searchDirs()) {
    const p = path.join(d, NAME);
    if (await executable(p)) return p;
  }
  return undefined;
}

/** How pymobiledevice3 reaches the device. */
export interface Pmd3Target {
  bin: string;
  udid: string;
  name?: string;
  /** Through Xcode's CoreDevice connection (no usbmuxd); otherwise through usbmuxd (USB or Wi-Fi sync). */
  native: boolean;
}

/** Python buffers stdout written to a pipe; entries should arrive as they are logged. */
export const PMD3_ENV: Record<string, string> = { PYTHONUNBUFFERED: "1" };

const route = (t: Pmd3Target) => ["--udid", t.udid, ...(t.native ? ["--native"] : [])];

/** `syslog live` as JSON lines. The level flags only spare the pipe; filters still run on each entry here. */
export function pmd3LiveArgs(t: Pmd3Target, level: "default" | "info" | "debug"): string[] {
  const lv = level === "default" ? ["--no-debug", "--no-info"] : level === "info" ? ["--no-debug"] : [];
  return ["syslog", "live", "--format", "json", ...lv, ...route(t)];
}

/** pymobiledevice3's log lines look like "<date> <host> pymobiledevice3.__main__[pid] ERROR <message>". */
const LOG_LINE = /^\S+ \S+ \S+ \S+\[\d+\] (ERROR|CRITICAL|WARNING) (.*)$/;

/** The error message(s) from pymobiledevice3's stderr, without its timestamps, host name and traceback hints. */
export function pmd3Failure(stderr: string): string {
  const lines = stderr.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const errors = lines.flatMap((l) => {
    const m = LOG_LINE.exec(l);
    return m && m[1] !== "WARNING" ? [m[2]] : [];
  });
  if (errors.length) return errors.join(" ");
  // A Python traceback or anything else: its last line says what went wrong.
  return lines.at(-1) ?? "";
}

const TYPES: Record<string, string> = {
  NOTICE: "Default",
  INFO: "Info",
  DEBUG: "Debug",
  ERROR: "Error",
  FAULT: "Fault",
  USER_ACTION: "Default",
};

const p2 = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;

/**
 * pymobiledevice3 gives this Mac's local time without an offset ("2026-01-15T10:00:01.5"),
 * converted from the entry's own Unix time. Returns it in `log`'s form, offset included.
 */
export function pmd3Time(t: string): string | undefined {
  const m = ISO.exec(t);
  if (!m) return undefined;
  const n = (i: number) => Number(m[i]);
  const local = new Date(n(1), n(2) - 1, n(3), n(4), n(5), n(6));
  const off = -local.getTimezoneOffset();
  const frac = (m[7] ?? "").padEnd(6, "0");
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}.${frac}${off < 0 ? "-" : "+"}${p2(off / 60)}${p2(off % 60)}`;
}

/** One line of `syslog live --format json` as an entry, or null for anything else. */
export function parsePmd3Line(line: string, detail: boolean, maxMsgChars: number): Entry | null {
  const t = line.trim();
  if (!t.startsWith("{")) return null;
  let o: unknown;
  try {
    o = JSON.parse(t);
  } catch {
    return null;
  }
  if (!isObj(o)) return null;
  const get = (k: string): unknown => (Object.hasOwn(o, k) ? Reflect.get(o, k) : undefined);
  const rawTime = str(get("timestamp"));
  const time = rawTime === undefined ? undefined : pmd3Time(rawTime);
  const processPath = str(get("filename"));
  const pid = num(get("pid"));
  if (time === undefined || processPath === undefined || pid === undefined) return null;
  let message = typeof get("message") === "string" ? String(get("message")) : "";
  if (message.length > maxMsgChars) message = message.slice(0, maxMsgChars) + TRUNCATED;
  const level = get("level");
  const label = get("label");
  const labelField = (k: string) => (isObj(label) && Object.hasOwn(label, k) ? str(Reflect.get(label, k)) : undefined);
  const senderPath = str(get("image_name"));
  const e: Entry = {
    time,
    type: (typeof level === "string" && TYPES[level]) || "Default",
    process: path.basename(processPath),
    pid,
    subsystem: labelField("subsystem"),
    category: labelField("category"),
    sender: senderPath === undefined ? undefined : path.basename(senderPath),
    message,
  };
  if (detail) {
    const d: Details = {
      thread_id: num(get("thread_id")),
      process_path: processPath,
      process_uuid: str(get("process_image_uuid")),
      sender_path: senderPath,
      sender_uuid: str(get("image_uuid")),
    };
    const kept = Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined));
    if (Object.keys(kept).length) e.details = kept;
  }
  return e;
}

/**
 * Pull the device's log store into `output` (a .logarchive that must not exist yet) with
 * `syslog collect`. On failure or timeout the partial archive is removed.
 */
export async function collectPmd3Archive(t: Pmd3Target, output: string, startUnix: number | undefined, timeoutMs: number) {
  const args = ["syslog", "collect", ...route(t)];
  if (startUnix !== undefined) args.push("--start-time", String(startUnix));
  args.push(output);
  // Never remove something that was already there: only an archive this call started gets cleaned up.
  const exists = await fs.lstat(output).then(
    () => true,
    () => false,
  );
  if (exists) throw new Error(`${output} already exists`);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = track(spawn(t.bin, args, { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, ...PMD3_ENV } }));
      let err = "";
      let timedOut = false;
      child.stderr.on("data", (c: Buffer) => {
        if (err.length < 8000) err += c.toString();
      });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, timeoutMs);
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        if (timedOut) reject(new Error(`Device archive took longer than ${timeoutMs / 1000}s`));
        else if (code !== 0) reject(new Error(`pymobiledevice3 syslog collect failed: ${pmd3Failure(err) || (signal ? `killed by ${signal}` : `exit ${code}`)}`));
        else resolve();
      });
    });
    const files = await fs.readdir(output);
    if (!files.includes("Info.plist")) throw new Error("The device sent an archive without Info.plist; it can't be read");
  } catch (e) {
    await fs.rm(output, { recursive: true, force: true });
    throw e;
  }
}
