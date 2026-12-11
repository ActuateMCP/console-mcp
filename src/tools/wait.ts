/** log_wait: block until a matching log message appears, so an agent knows when to act next. */
import { type ChildProcess, spawn } from "node:child_process";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Entry } from "../core/entries.js";
import { briefSearchShape, FILTERS_AS_LOG_SHOW, type Filters, resolveFilters, SAVED_SEARCH_TEXT, savedSearchName } from "../core/filters.js";
import { entryMatcher, type Level, needsDetails } from "../core/match.js";
import { fail, fitEntries, ok, trimmedNote } from "../core/respond.js";
import { deviceStreamShape, ensureMac, explainLogFailure, onEntries, spawnEnv, streamCommand } from "../core/run.js";
import { track } from "../core/children.js";
import { getSession, onSessionEnd, sessionSummary, type StreamSession, unreadEntries } from "../core/sessions.js";
import { server } from "../server.js";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

const PROGRESS_EVERY_MS = 10_000;
/** How long to let a stream flush its last lines after it was told to stop. */
const FLUSH_MS = 1_500;


/** Collects matches, and the entries seen just before the first one. */
class Collector {
  readonly matches: Entry[] = [];
  context: Entry[] = [];
  private ring: Entry[] = [];
  seen = 0;
  seenWithoutDetails = 0;
  constructor(
    private readonly match: (e: Entry) => boolean,
    private readonly count: number,
    private readonly contextMax: number,
    private readonly onDone: () => void,
  ) {}

  get done() {
    return this.matches.length >= this.count;
  }

  feed(e: Entry) {
    if (this.done) return;
    this.seen++;
    if (!e.details) this.seenWithoutDetails++;
    if (this.match(e)) {
      if (this.matches.length === 0) this.context = this.ring;
      this.matches.push(e);
      if (this.done) this.onDone();
      return;
    }
    if (this.matches.length > 0 || this.contextMax === 0) return;
    this.ring.push(e);
    if (this.ring.length > this.contextMax) this.ring.shift();
  }
}

/** Sends a progress notification every few seconds if the client asked for progress. */
function startProgress(extra: Extra, t0: number, timeoutMs: number, what: string): () => void {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) return () => {};
  const timer = setInterval(() => {
    const elapsed = Date.now() - t0;
    extra
      .sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress: Math.round(elapsed / 1000),
          total: Math.round(timeoutMs / 1000),
          message: `Waiting for ${what} (${Math.round(elapsed / 1000)}s)`,
        },
      })
      .catch(() => {
        // Progress is best-effort; the wait itself continues.
      });
  }, PROGRESS_EVERY_MS);
  return () => clearInterval(timer);
}

function childExited(c: ChildProcess) {
  return c.exitCode !== null || c.signalCode !== null;
}

/** Resolve once `c` has closed (all its output read), or after `ms`. */
function whenClosed(c: ChildProcess, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (childExited(c)) return resolve();
    const t = setTimeout(resolve, ms);
    c.once("close", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

/** Whether a filter value is in effect; buildPredicate() ignores empty strings and empty lists. */
const isSet = (v: unknown): boolean => v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0);

const DEVICE_SESSION_UNSUPPORTED: (keyof Filters)[] = ["subsystem", "category", "thread_id", "activity_id"];

interface WaitOpts {
  filters: Filters;
  level?: Level;
  count: number;
  timeoutMs: number;
  contextMax: number;
  extra: Extra;
  t0: number;
}

/** Mode A: watch an existing recording session without consuming its unread buffer. */
async function waitOnSession(s: StreamSession, o: WaitOpts) {
  const f = o.filters;
  if (s.format === "syslog") {
    const bad: string[] = DEVICE_SESSION_UNSUPPORTED.filter((k) => isSet(f[k]));
    if (isSet(f.exclude?.subsystem) || isSet(f.exclude?.category)) bad.push("exclude.subsystem/category");
    if (bad.length) {
      throw new Error(
        `Session ${s.id} records a device through idevicesyslog, whose entries have no ${bad.join(", ")}. ` +
          "Match on process, pid, library, message_contains, message_type or exclude (process/library/message_contains) instead.",
      );
    }
  }
  const matcher = entryMatcher(f, o.level);

  let finish: (why: "match" | "timeout" | "ended" | "cancelled") => void = () => {};
  const outcome = new Promise<"match" | "timeout" | "ended" | "cancelled">((resolve) => (finish = resolve));
  const col = new Collector(matcher, o.count, o.contextMax, () => finish("match"));

  // Scan what is already recorded but unread, then listen for new entries. Both happen in the
  // same synchronous turn, so no entry can slip in between them. The buffer is only read.
  for (const e of unreadEntries(s)) {
    col.feed(e);
    if (col.done) break;
  }

  const listener = (e: Entry) => col.feed(e);
  let cancelEnd: () => void = () => {};
  let timer: NodeJS.Timeout | undefined;
  let stopProgress: () => void = () => {};
  const onAbort = () => finish("cancelled");

  if (!col.done) {
    s.listeners.add(listener);
    cancelEnd = onSessionEnd(s, () => {
      // endSession() runs before `log` has flushed its last lines; keep listening until it closes.
      void whenClosed(s.child, FLUSH_MS).then(() => finish("ended"));
    });
    if (s.ended) void whenClosed(s.child, FLUSH_MS).then(() => finish("ended"));
    timer = setTimeout(() => finish("timeout"), o.timeoutMs);
    o.extra.signal.addEventListener("abort", onAbort, { once: true });
    if (o.extra.signal.aborted) finish("cancelled");
    stopProgress = startProgress(o.extra, o.t0, o.timeoutMs, `a match in session ${s.id}`);
  } else finish("match");

  let why: Awaited<typeof outcome>;
  try {
    why = await outcome;
  } finally {
    s.listeners.delete(listener);
    cancelEnd();
    clearTimeout(timer);
    stopProgress();
    o.extra.signal.removeEventListener("abort", onAbort);
  }
  // A match may have completed while the end/timeout was being processed.
  if (col.done) why = "match";

  const warnings: string[] = [];
  if (needsDetails(f) && col.seenWithoutDetails > 0) {
    warnings.push(
      `${col.seenWithoutDetails} of ${col.seen} entries had no details, so thread_id/activity_id could not match them. ` +
        "Start the session with detail: true to match on thread or activity.",
    );
  }
  return {
    matched: col.done,
    timed_out: why === "timeout",
    ...(why === "ended" ? { session_ended: true, end_reason: s.endReason ?? null } : {}),
    ...(why === "cancelled" ? { cancelled: true } : {}),
    waited_ms: Date.now() - o.t0,
    entries_checked: col.seen,
    ...(warnings.length ? { warnings } : {}),
    session: sessionSummary(s),
    matches: col.matches,
    context_before: col.context,
  };
}

/** Every filter key; log_wait needs at least one, or it would match the first entry of any kind. */
const FILTER_KEYS: (keyof Filters)[] = [
  "process",
  "pid",
  "subsystem",
  "category",
  "library",
  "message_contains",
  "message_type",
  "thread_id",
  "activity_id",
  "predicate",
];

/** Matches first, then the context entries closest to the first match, cut to stay under MAX_RESULT_CHARS. */
function fitWaitResult<T extends { matches: Entry[]; context_before: Entry[] }>(r: T, contextOn: boolean) {
  const { matches, context_before, ...rest } = r;
  const how = `Lower \`count\`${contextOn ? " or `context_before`" : ""}, or narrow the filters.`;
  const [m, c] = fitEntries(rest, [{ entries: matches, keep: "first" }, { entries: context_before, keep: "last" }], how);
  const left = matches.length - m + context_before.length - c;
  return {
    ...rest,
    ...(left ? { ...trimmedNote(left, how), ...(m < matches.length ? { matches_found: matches.length } : {}) } : {}),
    matches: matches.slice(0, m),
    context_before: c ? context_before.slice(-c) : [],
  };
}

/** Refuses a wait with no filter at all. */
function requireFilter(f: Filters): void {
  const ex = f.exclude;
  if (FILTER_KEYS.some((k) => isSet(f[k])) || (ex && Object.values(ex).some(isSet))) return;
  throw new Error(
    "log_wait needs at least one filter (process, pid, subsystem, category, library, message_contains, message_type, predicate, exclude or a saved_search); " +
      "without one the first entry of any kind matches.",
  );
}

const SCOPE_KEYS: (keyof Filters)[] = ["process", "pid", "subsystem", "category", "library", "thread_id", "activity_id", "predicate"];

interface StreamWaitInput {
  simulator?: string;
  device?: string;
  level: Level;
  signposts: boolean;
  detail: boolean;
}

/**
 * Mode B: run a live stream of our own. The scope filters (process, subsystem, ...) go to the
 * stream, and message_contains/message_type are matched here, so context_before holds what the
 * same process/subsystem logged just before the match. With no scope filter, everything goes
 * to the stream (an unfiltered stream is a firehose) and there is no context.
 */
async function waitOnStream(src: StreamWaitInput, o: WaitOpts) {
  ensureMac();
  const f = o.filters;
  const hasScope = SCOPE_KEYS.some((k) => isSet(f[k])) || isSet(src.device);
  const split = hasScope && o.contextMax > 0 && (isSet(f.message_contains) || isSet(f.message_type));
  const streamFilters: Filters = split ? { ...f, message_contains: undefined, message_type: undefined } : f;
  const matcher = split ? entryMatcher({ message_contains: f.message_contains, message_type: f.message_type }) : () => true;

  const { cmd, pred } = await streamCommand({ ...streamFilters, ...src });
  // After streamCommand, so a bad simulator or device is reported first.
  requireFilter(f);

  let finish: (why: "match" | "timeout" | "exited" | "cancelled") => void = () => {};
  const outcome = new Promise<"match" | "timeout" | "exited" | "cancelled">((resolve) => (finish = resolve));
  const col = new Collector(matcher, o.count, o.contextMax, () => finish("match"));

  const child = track(spawn(cmd.bin, cmd.args, { stdio: ["ignore", "pipe", "pipe"], env: spawnEnv(cmd) }));
  let stderr = "";
  let spawnError: Error | undefined;
  let exitCode: number | null = null;
  const flush = onEntries(child, cmd, src.detail, (e) => col.feed(e));
  child.stderr?.on("data", (c: Buffer) => {
    if (stderr.length < 4000) stderr += c.toString();
  });
  child.on("error", (err) => {
    spawnError = err;
    finish("exited");
  });
  child.on("close", (code) => {
    exitCode = code;
    flush();
    finish("exited");
  });
  const timer = setTimeout(() => finish("timeout"), o.timeoutMs);
  const onAbort = () => finish("cancelled");
  o.extra.signal.addEventListener("abort", onAbort, { once: true });
  if (o.extra.signal.aborted) finish("cancelled");
  const stopProgress = startProgress(o.extra, o.t0, o.timeoutMs, `a match from ${cmd.source}`);

  let why: Awaited<typeof outcome>;
  try {
    why = await outcome;
  } finally {
    clearTimeout(timer);
    stopProgress();
    o.extra.signal.removeEventListener("abort", onAbort);
    if (!childExited(child)) {
      child.kill("SIGINT");
      await whenClosed(child, FLUSH_MS);
      if (!childExited(child)) {
        child.kill("SIGKILL");
        await whenClosed(child, FLUSH_MS);
      }
    }
  }
  if (col.done) why = "match";
  if (spawnError) throw new Error(`Could not start ${cmd.bin} (${cmd.source}): ${spawnError.message}`);
  if (why === "exited" && col.matches.length === 0 && exitCode !== 0) {
    throw new Error(`Live stream failed (${cmd.source}): ${explainLogFailure(stderr) || `exit code ${exitCode}`}`);
  }

  return {
    matched: col.done,
    timed_out: why === "timeout",
    ...(why === "exited" ? { stream_ended: true, end_reason: explainLogFailure(stderr) || `exited with code ${exitCode}` } : {}),
    ...(why === "cancelled" ? { cancelled: true } : {}),
    waited_ms: Date.now() - o.t0,
    source: cmd.source,
    predicate: pred ?? null,
    ...(split
      ? {
          matched_here: {
            ...(isSet(f.message_contains) ? { message_contains: f.message_contains } : {}),
            ...(isSet(f.message_type) ? { message_type: f.message_type } : {}),
          },
        }
      : {}),
    ...(o.contextMax > 0 && !split
      ? {
          context_note: hasScope
            ? "No context: every streamed entry was a match candidate."
            : "No context: without a process/pid/subsystem/category/library filter the stream is filtered on the message itself. Add a scope filter to get the lead-up.",
        }
      : {}),
    entries_checked: col.seen,
    matches: col.matches,
    context_before: col.context,
  };
}

server.registerTool(
  "log_wait",
  {
    title: "Wait for a log message",
    description:
      "Block until a log entry matching the filters (at least one) appears (or `count` of them), then return it with the entries logged just before it, " +
      "e.g. to wait for an app's 'ready' message or the error an action logs. A timeout returns matched: false, not an error. " +
      "Best: log_stream_start, trigger the action, then log_wait with that session_id. It also finds unread entries that arrived before the call, " +
      "and doesn't consume them (no `predicate` in this mode). Without session_id it streams this Mac, a `simulator` or a `device` itself " +
      "and misses anything logged before the call. " +
      FILTERS_AS_LOG_SHOW,
    inputSchema: {
      session_id: z
        .string()
        .min(1, "session_id can't be empty")
        .optional()
        .describe("A running recording from log_stream_start to watch (recommended). Omit to stream on demand."),
      ...briefSearchShape,
      saved_search: savedSearchName.optional().describe(SAVED_SEARCH_TEXT),
      simulator: z
        .string()
        .min(1, "simulator can't be empty")
        .optional()
        .describe("Without session_id: watch a booted simulator (name, UDID or 'booted') instead of this Mac"),
      ...deviceStreamShape,
      level: z
        .enum(["default", "info", "debug"])
        .optional()
        .describe(
          "Include info/debug messages (with session_id it can only narrow the session's level)",
        ),
      signposts: z.boolean().optional().describe("Without session_id: include signpost events"),
      detail: z
        .boolean()
        .optional()
        .describe("Without session_id: add a `details` object per entry (thread, activity, image paths, ...)"),
      count: z.number().int().min(1).max(100).default(1).describe("Return once this many matches have been seen"),
      timeout_seconds: z
        .number()
        .min(0)
        .max(600)
        .default(30)
        .describe("Give up after this long and return matched: false. With session_id, 0 only checks what is already recorded."),
      context_before: z
        .number()
        .int()
        .min(0)
        .max(200)
        .default(10)
        .describe(
          "Also return up to this many entries seen just before the first match",
        ),
    },
  },
  async (a, extra) => {
    const t0 = Date.now();
    try {
      const { session_id, simulator, device, level, signposts, detail, count, timeout_seconds, context_before, ...rest } = a;
      const filters = await resolveFilters(rest);
      const opts = { filters, count, timeoutMs: timeout_seconds * 1000, contextMax: context_before, extra, t0 };
      if (session_id !== undefined) {
        const s = getSession(session_id);
        const bad = [
          simulator !== undefined ? "simulator" : "",
          device !== undefined ? "device" : "",
          signposts !== undefined ? "signposts" : "",
          detail !== undefined ? "detail" : "",
        ].filter(Boolean);
        if (bad.length) {
          throw new Error(
            `${bad.join(", ")} can't be set with session_id: the session already chose its source and options (${s.source}). ` +
              "Omit them, or omit session_id to stream on demand.",
          );
        }
        requireFilter(filters);
        return ok(fitWaitResult(await waitOnSession(s, { ...opts, level }), context_before > 0));
      }
      if (timeout_seconds < 1) throw new Error("timeout_seconds must be at least 1 without session_id");
      return ok(
        fitWaitResult(
          await waitOnStream(
            { simulator, device, level: level ?? "default", signposts: signposts ?? false, detail: detail ?? false },
            opts,
          ),
          context_before > 0,
        ),
      );
    } catch (e) {
      return fail(e);
    }
  },
);
