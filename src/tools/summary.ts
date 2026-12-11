/** log_summary: aggregate a time range of the unified log instead of returning raw entries. */
import { z } from "zod";
import { messageTemplate } from "../core/collapse.js";
import type { Entry } from "../core/entries.js";
import { briefFilterShape, buildPredicate, checkTimeRange, dateSchema, FILTERS_AS_LOG_SHOW, lastSchema, normalizeDate, resolveFilters } from "../core/filters.js";
import { fail, ok } from "../core/respond.js";
import { entryTimeMs } from "../core/entries.js";
import { checkArchive, ensureMac, levelFlags, type LogCommand, logCommand, runLogEntries } from "../core/run.js";
import { server } from "../server.js";
import { rangeField } from "./logs.js";

/**
 * Distinct message templates tracked (overall, and again for Error+Fault); later new templates are only counted.
 * A busy Mac logs about 70k distinct templates an hour (debug level); an unfiltered 1h summary peaked under 300 MB RSS.
 */
export const MAX_TEMPLATES = 100_000;
/** Distinct keys tracked per top-N table (processes, subsystems, ...). */
const MAX_KEYS = 5_000;
/** Distinct processes remembered per template. */
const MAX_TEMPLATE_PROCS = 16;
const EXAMPLE_CHARS = 300;
const MAX_BUCKETS = 30;
/** Fine histogram buckets kept while streaming; beyond this the width steps up. */
const MAX_FINE_BUCKETS = 2_000;
const TIMEOUT_MS = 300_000;
/** Bucket widths in seconds; each is a multiple of the one before, so fine buckets merge exactly. */
const WIDTHS = [1, 2, 10, 30, 60, 300, 600, 1800, 3600, 10800, 21600, 43200, 86400];

const isErr = (type: string) => type === "Error" || type === "Fault";

/** Parse `log`'s "2026-12-09 19:52:47.173616-0600" into epoch ms. */
/** `log`'s entry time as epoch ms (kept under this name for the summary's callers). */
export const parseLogTime = entryTimeMs;

const pad = (v: number, w = 2) => String(v).padStart(w, "0");
/** Local "YYYY-MM-DD HH:MM:SS", the format `start`/`end` take. */
function localTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
/** Drop the timezone and sub-millisecond digits from a log timestamp. */
const shortTime = (t: string) => t.replace(/^(.{19}(?:\.\d{3})?)\d*[+-]\d{4}$/, "$1");

class Counter {
  readonly counts = new Map<string, { n: number; err: number }>();
  /** Entries whose key arrived after MAX_KEYS distinct keys and so weren't tracked. */
  untracked = 0;
  add(key: string, err: boolean) {
    let c = this.counts.get(key);
    if (!c) {
      if (this.counts.size >= MAX_KEYS) {
        this.untracked++;
        return;
      }
      this.counts.set(key, (c = { n: 0, err: 0 }));
    }
    c.n++;
    if (err) c.err++;
  }
  top(k: number) {
    return [...this.counts.entries()]
      .sort((a, b) => b[1].n - a[1].n)
      .slice(0, k)
      .map(([name, c]) => ({ name, count: c.n, ...(c.err ? { errors: c.err } : {}) }));
  }
}

interface TemplateStat {
  count: number;
  err: number;
  example: string;
  procs: Map<string, number>;
  first: string;
  last: string;
}

class Templates {
  readonly stats = new Map<string, TemplateStat>();
  untracked = 0;
  add(tpl: string, e: Entry) {
    let s = this.stats.get(tpl);
    if (!s) {
      if (this.stats.size >= MAX_TEMPLATES) {
        this.untracked++;
        return;
      }
      const example = e.message.length > EXAMPLE_CHARS ? e.message.slice(0, EXAMPLE_CHARS) + "…" : e.message;
      s = { count: 0, err: 0, example, procs: new Map(), first: e.time, last: e.time };
      this.stats.set(tpl, s);
    }
    s.count++;
    if (isErr(e.type)) s.err++;
    s.last = e.time;
    const p = s.procs.get(e.process);
    if (p !== undefined) s.procs.set(e.process, p + 1);
    else if (s.procs.size < MAX_TEMPLATE_PROCS) s.procs.set(e.process, 1);
  }
  top(k: number, examples: boolean, withErr: boolean) {
    return [...this.stats.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, k)
      .map(([template, s]) => ({
        count: s.count,
        ...(withErr && s.err ? { errors: s.err } : {}),
        template,
        // The example adds nothing when the template has no placeholders.
        ...(examples && s.example.replace(/\s+/g, " ").trim() !== template ? { example: s.example } : {}),
        processes: Object.fromEntries([...s.procs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)),
        first: shortTime(s.first),
        last: shortTime(s.last),
      }));
  }
}

/** Histogram that starts at 1s buckets and widens as needed, so memory stays bounded for any range. */
class Histogram {
  private wi = 0;
  private buckets = new Map<number, { n: number; err: number }>();
  min = Infinity;
  max = -Infinity;
  unparsed = 0;
  add(ms: number | undefined, err: boolean) {
    if (ms === undefined) {
      this.unparsed++;
      return;
    }
    if (ms < this.min) this.min = ms;
    if (ms > this.max) this.max = ms;
    const k = this.key(ms);
    let b = this.buckets.get(k);
    if (!b) {
      this.buckets.set(k, (b = { n: 0, err: 0 }));
      if (this.buckets.size > MAX_FINE_BUCKETS) {
        this.widen(this.wi + 1);
        b = this.buckets.get(this.key(ms));
      }
    }
    if (b) {
      b.n++;
      if (err) b.err++;
    }
  }
  private width(i: number) {
    return (i < WIDTHS.length ? WIDTHS[i] : 86400 * 2 ** (i - WIDTHS.length + 1)) * 1000;
  }
  private key(ms: number) {
    const w = this.width(this.wi);
    return Math.floor(ms / w) * w;
  }
  private widen(i: number) {
    const old = this.buckets;
    this.wi = i;
    this.buckets = new Map();
    for (const [k, v] of old) {
      const nk = this.key(k);
      const b = this.buckets.get(nk);
      if (b) {
        b.n += v.n;
        b.err += v.err;
      } else this.buckets.set(nk, { ...v });
    }
  }
  /** Widen until the observed range fits in MAX_BUCKETS, and list the buckets that have entries (`errors` only when non-zero). */
  finish() {
    if (this.min === Infinity) return { bucket_seconds: 0, buckets: [] };
    while (Math.floor(this.max / this.width(this.wi)) - Math.floor(this.min / this.width(this.wi)) + 1 > MAX_BUCKETS) {
      this.widen(this.wi + 1);
    }
    const w = this.width(this.wi);
    const buckets = [];
    for (let k = this.key(this.min); k <= this.max; k += w) {
      const b = this.buckets.get(k);
      if (b?.n) buckets.push({ start: localTime(k), count: b.n, ...(b.err ? { errors: b.err } : {}) });
    }
    return { bucket_seconds: w / 1000, buckets };
  }
}


// `detail` only changes per-entry output, which a summary doesn't return.
const { detail: _detail, ...summaryFilterShape } = briefFilterShape;

server.registerTool(
  "log_summary",
  {
    title: "Summarize the unified log",
    description:
      "Summarize a time range instead of returning entries: counts by type, top processes/subsystems/libraries, the most frequent " +
      "messages (numbers, hex, UUIDs and IPs templated so variants group) overall and for errors, and a histogram over time (empty buckets left out). " +
      "Use it first on a big or unfamiliar range, then drill in with log_show. Time options (last, start/end, archive) as in log_show. " +
      FILTERS_AS_LOG_SHOW,
    inputSchema: {
      ...summaryFilterShape,
      last: lastSchema.optional().describe("Lookback window: 30s, 5m, 2h, 1d, or 'boot' (since last boot). Default 5m"),
      start: dateSchema.optional().describe("'YYYY-MM-DD HH:MM[:SS]' local time (or with +hhmm), or 'YYYY-MM-DD'"),
      end: dateSchema.optional(),
      archive: z.string().min(1, "archive can't be empty").optional().describe("Path to a .logarchive (e.g. from log_collect); `last` counts back from its end"),
      top: z.number().int().min(1).max(100).default(15).describe("Rows per top-N table"),
      include_examples: z.boolean().default(true).describe("Add one real example message (up to 300 chars) per template"),
      histogram: z.boolean().default(true).describe("Include counts over time"),
    },
  },
  async (a) => {
    try {
      ensureMac();
      if (a.end && !a.start) throw new Error("`end` needs `start`");
      if (a.start && a.last) throw new Error("Use either `last` or `start`/`end`, not both");
      if (a.archive && a.simulator) throw new Error("Use either `archive` or `simulator`, not both");
      checkTimeRange(a.start, a.end);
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

      const types = new Map<string, number>();
      const processes = new Counter();
      const subsystems = new Counter();
      const pairs = new Counter();
      const senders = new Counter();
      const templates = new Templates();
      const errTemplates = new Templates();
      const hist = new Histogram();
      let first: string | undefined;
      let last: string | undefined;
      let firstMs = Infinity;
      let lastMs = -Infinity;

      const observe = (e: Entry) => {
        const err = isErr(e.type);
        types.set(e.type || "(none)", (types.get(e.type || "(none)") ?? 0) + 1);
        processes.add(e.process || "(none)", err);
        subsystems.add(e.subsystem ?? "(none)", err);
        if (e.subsystem) pairs.add(`${e.subsystem} / ${e.category ?? "(none)"}`, err);
        senders.add(e.sender ?? "(none)", err);
        const tpl = messageTemplate(e.message);
        templates.add(tpl, e);
        if (err) errTemplates.add(tpl, e);
        const ms = parseLogTime(e.time);
        hist.add(ms, err);
        // `log show` is chronological, but compare anyway so archives merged from several sources stay right.
        if (ms === undefined) {
          first ??= e.time;
          last = e.time;
        } else {
          if (ms < firstMs) [firstMs, first] = [ms, e.time];
          if (ms >= lastMs) [lastMs, last] = [ms, e.time];
        }
      };

      const base = await logCommand(a.simulator, args);
      // Errors name the archive, not "this Mac".
      const cmd: LogCommand = a.archive ? { ...base, source: a.archive } : base;
      const r = await runLogEntries(cmd, { keepLast: 0, timeoutMs: TIMEOUT_MS, detail: false, observe });

      const errCount = (types.get("Error") ?? 0) + (types.get("Fault") ?? 0);
      const capped: string[] = [];
      if (templates.untracked) capped.push(`${templates.untracked} entries had a template beyond the first ${MAX_TEMPLATES} distinct ones and are not in top_messages`);
      if (errTemplates.untracked) capped.push(`${errTemplates.untracked} Error/Fault entries are not in top_error_messages (template cap ${MAX_TEMPLATES})`);
      for (const [name, c] of [["processes", processes], ["subsystems", subsystems], ["subsystem_categories", pairs], ["libraries", senders]] as const) {
        if (c.untracked) capped.push(`${c.untracked} entries not in top_${name} (more than ${MAX_KEYS} distinct)`);
      }
      if (capped.length) {
        capped.push(
          "total, by_type, error_fault, histogram and every listed count are exact; the capped tables only miss keys first seen after the cap " +
            "(distinct_templates stops at it). For complete tables narrow with process, subsystem or message_type, or use a shorter range.",
        );
      }
      const { bucket_seconds, buckets } = hist.finish();
      const out: Record<string, unknown> = {
        source: cmd.source,
        range: rangeField(a),
        level: a.level,
        predicate: pred ?? null,
        total: r.total,
        ...(r.hidden ? { hidden_own_entries: r.hidden } : {}),
        ...(r.timedOut
          ? {
              warning:
                `log show hit the ${TIMEOUT_MS / 1000} s limit before reading the whole range: this summary covers only its earliest part (up to \`last\` below). ` +
                "Narrow the time range or add filters.",
            }
          : {}),
        first: first ?? null,
        last: last ?? null,
        by_type: Object.fromEntries([...types.entries()].sort((x, y) => y[1] - x[1])),
        error_fault: errCount,
        distinct_templates: templates.stats.size,
        ...(capped.length ? { capped } : {}),
        top_processes: processes.top(a.top),
        top_subsystems: subsystems.top(a.top),
        top_subsystem_categories: pairs.top(a.top),
        top_libraries: senders.top(a.top),
        top_messages: templates.top(a.top, a.include_examples, errCount < r.total),
        // When every entry is an Error/Fault (e.g. message_type filter), this would repeat top_messages.
        ...(errCount < r.total ? { top_error_messages: errTemplates.top(a.top, a.include_examples, false) } : {}),
        ...(a.histogram ? { bucket_seconds, histogram: buckets } : {}),
        ...(a.histogram && hist.unparsed ? { unparsed_times: hist.unparsed } : {}),
      };
      if (r.total === 0) {
        out.hint = "Nothing matched. Widen the time range (`last`), loosen filters, or set level 'info'/'debug' to include those messages.";
      }
      return ok(out);
    } catch (e) {
      return fail(e);
    }
  },
);
