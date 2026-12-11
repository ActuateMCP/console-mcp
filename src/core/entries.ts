/** Parsing `log` ndjson output into compact entries. */
import path from "node:path";
import { MAX_MSG_CHARS } from "./config.js";

export interface Signpost {
  id?: string;
  name?: string;
  type?: string;
  scope?: string;
}

export interface BacktraceFrame {
  image_uuid?: string;
  image_offset?: number;
}

/** The fields Console.app shows in its detail pane, returned when `detail: true`. */
export interface Details {
  thread_id?: number;
  activity_id?: number;
  parent_activity_id?: number;
  creator_activity_id?: number;
  trace_id?: string;
  format_string?: string;
  process_path?: string;
  process_uuid?: string;
  sender_path?: string;
  sender_uuid?: string;
  sender_pc?: number;
  boot_uuid?: string;
  user_id?: number;
  signpost?: Signpost;
  backtrace?: BacktraceFrame[];
}

export interface Entry {
  time: string;
  type: string;
  process: string;
  pid: number;
  subsystem?: string;
  category?: string;
  sender?: string;
  message: string;
  details?: Details;
}

export type Json = Record<string, unknown>;

/** Appended to a message cut at MAX_MSG_CHARS. */
export const TRUNCATED = "…[truncated]";

export const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
export const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
/** A non-zero number, for IDs where 0 means "none". */
export const id = (v: unknown): number | undefined => (typeof v === "number" && v !== 0 ? v : undefined);
export const isObj = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);
export const toJson = (v: object): Json => Object.fromEntries(Object.entries(v));

/**
 * traceID and signpostID are 64-bit and lose precision as JS numbers,
 * so read their digits straight from the raw line.
 */
export function rawUint(line: string, key: string): string | undefined {
  const m = new RegExp(`"${key}":(\\d+)`).exec(line);
  return m && m[1] !== "0" ? m[1] : undefined;
}

export function parseDetails(o: Json, raw: string): Details {
  const d: Details = {
    thread_id: id(o.threadID),
    activity_id: id(o.activityIdentifier),
    parent_activity_id: id(o.parentActivityIdentifier),
    creator_activity_id: id(o.creatorActivityID),
    trace_id: rawUint(raw, "traceID"),
    format_string: str(o.formatString),
    process_path: str(o.processImagePath),
    process_uuid: str(o.processImageUUID),
    sender_path: str(o.senderImagePath),
    sender_uuid: str(o.senderImageUUID),
    sender_pc: num(o.senderProgramCounter),
    boot_uuid: str(o.bootUUID),
    user_id: num(o.userID),
  };
  const sp: Signpost = {
    id: rawUint(raw, "signpostID"),
    name: str(o.signpostName),
    type: str(o.signpostType),
    scope: str(o.signpostScope),
  };
  if (sp.name || sp.id) d.signpost = sp;
  if (isObj(o.backtrace)) {
    const frames = toJson(o.backtrace).frames;
    if (Array.isArray(frames)) {
      d.backtrace = frames.filter(isObj).map((f) => {
        const fj = toJson(f);
        return { image_uuid: str(fj.imageUUID), image_offset: num(fj.imageOffset) };
      });
    }
  }
  return d;
}

export function parseLine(line: string, detail: boolean): Entry | null {
  const t = line.trim();
  if (!t.startsWith("{")) return null; // skip "Filtering the log data using..." banners
  let parsed: unknown;
  try {
    parsed = JSON.parse(t);
  } catch {
    return null;
  }
  if (!isObj(parsed)) return null;
  const o = toJson(parsed);
  const time = str(o.timestamp);
  // `log show` ends with a summary object like {"count":N,"finished":1}; it has no timestamp.
  if (!time) return null;
  let msg = str(o.eventMessage) ?? "";
  if (msg.length > MAX_MSG_CHARS) msg = msg.slice(0, MAX_MSG_CHARS) + TRUNCATED;
  const sender = str(o.senderImagePath);
  const e: Entry = {
    time,
    type: str(o.messageType) ?? str(o.eventType) ?? "",
    process: path.basename(str(o.processImagePath) ?? ""),
    pid: num(o.processID) ?? -1,
    subsystem: str(o.subsystem),
    category: str(o.category),
    sender: sender ? path.basename(sender) : undefined,
    message: msg,
  };
  if (detail) e.details = parseDetails(o, t);
  return e;
}

/** `log`'s "2026-12-09 19:52:47.173616-0600" as epoch ms, or undefined if it isn't in that form. */
const TIME_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?([+-])(\d{2})(\d{2})$/;
export function entryTimeMs(t: string): number | undefined {
  const m = TIME_RE.exec(t);
  if (!m) return undefined;
  const n = (i: number) => Number(m[i]);
  const ms = m[7] ? Number(m[7].padEnd(3, "0").slice(0, 3)) : 0;
  const offset = (m[8] === "-" ? -1 : 1) * (n(9) * 60 + n(10)) * 60_000;
  return Date.UTC(n(1), n(2) - 1, n(3), n(4), n(5), n(6), ms) - offset;
}
