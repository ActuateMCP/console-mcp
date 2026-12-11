/** Background recording sessions started by log_stream_start. */
import type { ChildProcess } from "node:child_process";
import type { Entry } from "./entries.js";
import { localStamp } from "./time.js";

export const MAX_SESSIONS = 8;

export interface StreamSession {
  id: string;
  source: string;
  /** What produces the entries: `log` (ndjson), pymobiledevice3 (pmd3) or idevicesyslog (syslog, no subsystem/category) */
  format: "ndjson" | "pmd3" | "syslog";
  predicate: string | null;
  started: Date;
  ended?: Date;
  endReason?: string;
  child: ChildProcess;
  deadline: NodeJS.Timeout;
  /**
   * Unread entries, oldest first, after the first `skip` (dropped already, removed lazily so a full buffer
   * costs O(1) per entry). Read them with unreadEntries(). At most maxBuffer are unread; overflow counts as dropped.
   */
  buffer: Entry[];
  skip: number;
  maxBuffer: number;
  /** The `level` and `detail` the session was started with. */
  level: string;
  detail: boolean;
  received: number;
  delivered: number;
  dropped: number;
  stderr: string;
  /** Called with every entry as it arrives (used by log_wait). */
  listeners: Set<(e: Entry) => void>;
}

export const sessions = new Map<string, StreamSession>();

export const endListeners = new WeakMap<StreamSession, Set<() => void>>();

export function endSession(s: StreamSession, reason: string) {
  if (s.ended) return;
  s.ended = new Date();
  s.endReason = reason;
  clearTimeout(s.deadline);
  s.child.kill("SIGINT");
  for (const f of endListeners.get(s) ?? []) f();
}

/** Add an entry to a session's unread buffer and tell anyone waiting on it. */
export function addSessionEntry(s: StreamSession, e: Entry) {
  s.received++;
  s.buffer.push(e);
  if (s.buffer.length - s.skip > s.maxBuffer) {
    s.skip++;
    s.dropped++;
    if (s.skip >= Math.max(64, s.maxBuffer >> 2)) unreadEntries(s);
  }
  for (const f of s.listeners) f(e);
}

/** The session's unread entries, oldest first (at most maxBuffer). */
export function unreadEntries(s: StreamSession): Entry[] {
  if (s.skip) {
    s.buffer.splice(0, s.skip);
    s.skip = 0;
  }
  return s.buffer;
}

/** Replace the unread entries with `rest` (what is left after a read). */
export function setUnread(s: StreamSession, rest: Entry[]) {
  s.buffer = rest;
  s.skip = 0;
}

/** Run `f` when the session ends; returns a function that cancels it. */
export function onSessionEnd(s: StreamSession, f: () => void): () => void {
  let set = endListeners.get(s);
  if (!set) endListeners.set(s, (set = new Set()));
  set.add(f);
  return () => set?.delete(f);
}

export function sessionSummary(s: StreamSession) {
  return {
    session_id: s.id,
    source: s.source,
    predicate: s.predicate,
    running: !s.ended,
    started: localStamp(s.started, { ms: true }),
    ...(s.ended ? { ended: localStamp(s.ended, { ms: true }), end_reason: s.endReason } : {}),
    received: s.received,
    delivered: s.delivered,
    unread: s.buffer.length - s.skip,
    dropped: s.dropped,
  };
}

export function getSession(sid: string): StreamSession {
  const s = sessions.get(sid);
  if (!s) throw new Error(`No recording session ${sid}. Active: ${[...sessions.keys()].join(", ") || "none"}`);
  return s;
}

export function stopAllSessions() {
  for (const s of sessions.values()) endSession(s, "server exiting");
}
