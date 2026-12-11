/** Log files under ~/Library/Logs, /Library/Logs and /var/log. */
import os from "node:os";
import path from "node:path";
import { LOG_DIRS, MAX_MSG_CHARS } from "../core/config.js";
import { localStamp } from "../core/time.js";
import { spawn } from "node:child_process";
import { Readable, pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import { track } from "../core/children.js";
import { StringDecoder } from "node:string_decoder";
import { createReadStream, promises as fs } from "node:fs";
import { fail, ok, text } from "../core/respond.js";
import { server } from "../server.js";
import { trimTo } from "../core/run.js";
import vm from "node:vm";
import { z } from "zod";

// ---------- log files (~/Library/Logs, /Library/Logs, /var/log) ----------

const MAX_WALK_FILES = 20_000;
const MAX_WALK_DEPTH = 6;
const MAX_GZ_BYTES = 50 * 1024 * 1024;
const MAX_GUNZIPPED_BYTES = 256 * 1024 * 1024;

interface LogFile {
  path: string;
  size: number;
  modified: string;
  /** Set when read_log_file would refuse it as binary. */
  binary?: true;
}

/** Real paths of the log roots that exist, so symlinked roots like /var/log are compared correctly. */
export async function realRoots(): Promise<string[]> {
  const out: string[] = [];
  for (const r of LOG_DIRS) {
    try {
      out.push(await fs.realpath(r));
    } catch {}
  }
  return out;
}

async function walkLogs(): Promise<{ files: LogFile[]; truncated: boolean; unreadable: string[] }> {
  const files: LogFile[] = [];
  // Sort on the instant: local-time strings sort wrong across a daylight-saving change.
  const mtimes = new Map<LogFile, number>();
  const unreadable: string[] = [];
  let truncated = false;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (files.length >= MAX_WALK_FILES) {
      truncated = true;
      return;
    }
    let ents;
    try {
      ents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      unreadable.push(dir);
      return;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      // DiagnosticReports are covered by the crash-report tools.
      if (e.isDirectory() && e.name !== "DiagnosticReports" && depth < MAX_WALK_DEPTH) await walk(p, depth + 1);
      else if (e.isFile()) {
        if (files.length >= MAX_WALK_FILES) {
          truncated = true;
          return;
        }
        try {
          const st = await fs.stat(p);
          const f: LogFile = { path: p, size: st.size, modified: localStamp(st.mtime) };
          files.push(f);
          mtimes.set(f, st.mtimeMs);
        } catch {}
      }
    }
  };
  for (const root of await realRoots()) await walk(root, 0);
  files.sort((x, y) => (mtimes.get(y) ?? 0) - (mtimes.get(x) ?? 0));
  return { files, truncated, unreadable };
}

/** Resolve a user-supplied path and make sure it is a regular file inside a log root. */
export async function resolveLogFile(p: string): Promise<{ real: string; size: number }> {
  const expanded = p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
  if (!path.isAbsolute(expanded)) throw new Error("path must be absolute (use a path from list_log_files)");
  let real: string;
  try {
    real = await fs.realpath(expanded);
  } catch {
    throw new Error(`No such log file: ${p}`);
  }
  const roots = await realRoots();
  if (!roots.some((r) => real.startsWith(r + path.sep))) {
    throw new Error(`Not inside a log folder (${LOG_DIRS.join(", ")}): ${p}`);
  }
  const st = await fs.stat(real);
  if (!st.isFile()) throw new Error(`Not a file: ${p}`);
  return { real, size: st.size };
}

/** .gz and .bz2 files are read decompressed; anything else as-is. */
type Compression = "gz" | "bz2" | null;

function compressionOf(file: string): Compression {
  return file.endsWith(".gz") ? "gz" : file.endsWith(".bz2") ? "bz2" : null;
}

async function looksBinary(file: string): Promise<boolean> {
  const fh = await fs.open(file, "r");
  try {
    const b = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(b, 0, b.length, 0);
    return b.subarray(0, bytesRead).includes(0);
  } finally {
    await fh.close();
  }
}

server.registerTool(
  "list_log_files",
  {
    title: "List log files",
    description:
      "List plain log files under ~/Library/Logs, /Library/Logs and /var/log (Console.app's Log Reports and log-folder sections), newest first. " +
      "Includes app logs (e.g. ~/Library/Logs/<App>/), install.log, wifi.log, system.log. Crash reports are in list_crash_reports. " +
      "`binary: true` marks files read_log_file can't show as text.",
    inputSchema: {
      path_contains: z.string().optional().describe("Case-insensitive filter on the full path, e.g. 'install' or 'Claude'"),
      limit: z.number().int().min(1).max(1000).default(100),
    },
  },
  async (a) => {
    try {
      const w = await walkLogs();
      let files = w.files;
      if (a.path_contains) {
        const n = a.path_contains.toLowerCase();
        files = files.filter((f) => f.path.toLowerCase().includes(n));
      }
      const page = files.slice(0, a.limit);
      // Sniff only the returned page: a few ms per hundred files, where sniffing the whole walk would cost far more.
      for (const f of page) {
        if (compressionOf(f.path)) continue; // compressed bytes look binary; the reader decompresses them
        try {
          if (await looksBinary(f.path)) f.binary = true;
        } catch {} // unreadable: read_log_file reports why
      }
      return ok({
        searched: LOG_DIRS,
        total: files.length,
        returned: page.length,
        ...(w.truncated ? { warning: `Stopped after ${MAX_WALK_FILES} files; use path_contains to narrow.` } : {}),
        ...(w.unreadable.length ? { unreadable_folders: w.unreadable.slice(0, 20) } : {}),
        files: page,
      });
    } catch (e) {
      return fail(e);
    }
  },
);

/**
 * The file's bytes, decompressed for .gz and .bz2. pipeline() makes a read error reach the consumer and
 * closes the file when the consumer stops early (an error, or a size limit).
 */
function openText(file: string, compression: Compression): Readable {
  if (compression === "bz2") return Readable.from(bunzip(file));
  const src = createReadStream(file);
  if (compression === null) return src;
  return pipeline(src, createGunzip(), () => {});
}

/**
 * A .bz2 file decompressed by /usr/bin/bzip2 (node has no bzip2 decoder). Fails if bzip2 does;
 * when the consumer stops early, the generator's `finally` kills bzip2.
 */
async function* bunzip(file: string): AsyncGenerator<Buffer> {
  const child = track(spawn("/usr/bin/bzip2", ["-dc", "--", file], { stdio: ["ignore", "pipe", "pipe"] }));
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => {
    if (stderr.length < 2000) stderr += c.toString();
  });
  const done = new Promise<string | null>((resolve) => {
    child.once("error", (e) => resolve(e.message));
    child.once("close", (code, signal) => resolve(code === 0 ? null : signal ? `killed by ${signal}` : `exit code ${code}`));
  });
  try {
    for await (const c of child.stdout) yield Buffer.isBuffer(c) ? c : Buffer.from(String(c));
    const failed = await done;
    if (failed !== null) throw new Error(`Couldn't decompress ${file} (bzip2: ${stderr.trim() || failed})`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

const BINARY_SNIFF_BYTES = 8192;

function binaryError(p: string): Error {
  return new Error(`${p} is a binary file (e.g. .asl, .aapbz); it can't be read as text`);
}

function pastEnd(offset: number, total: number, what: string): Error {
  const last = Math.max(0, total - 1);
  return new Error(`offset ${offset} is past the end of the file (${total} bytes${what}); use an offset of 0–${last}, or omit it to read the end`);
}

/** How `contains` is matched. `regex` is the compiled pattern when `regex: true`. */
interface MatchSpec {
  contains: string;
  regex: RegExp | null;
  caseSensitive: boolean;
}

/** Regex matching tests only the first REGEX_LINE_CHARS characters of each line, and stops after REGEX_BUDGET_MS. */
const REGEX_LINE_CHARS = 64 * 1024;
const REGEX_BUDGET_MS = 10_000;
/** Lines are regex-tested in batches; a batch is flushed at this many lines or characters. */
const REGEX_BATCH_LINES = 5000;
const REGEX_BATCH_CHARS = 4 * 1024 * 1024;

/**
 * Tests lines against a regex in a vm script with a timeout, so catastrophic backtracking is cut off
 * by the time budget instead of hanging the server.
 */
class RegexBatcher {
  private readonly st: { re: RegExp; lines: string[]; out: number[]; done: number };
  private readonly ctx: vm.Context;
  private readonly script = new vm.Script("for (; st.done < st.lines.length; st.done++) if (st.re.test(st.lines[st.done])) st.out.push(st.done);");
  private spent = 0;

  constructor(re: RegExp) {
    this.st = { re, lines: [], out: [], done: 0 };
    this.ctx = vm.createContext({ st: this.st });
  }

  /** Indexes of the matching lines, and how many lines were tested (fewer when the budget ran out). */
  test(lines: string[]): { matched: number[]; tested: number; timedOut: boolean } {
    this.st.lines = lines;
    this.st.out = [];
    this.st.done = 0;
    const left = REGEX_BUDGET_MS - this.spent;
    let timedOut = left <= 0;
    if (!timedOut) {
      const t0 = performance.now();
      try {
        this.script.runInContext(this.ctx, { timeout: Math.max(1, Math.ceil(left)) });
      } catch (e) {
        // The timeout error comes from the vm context's realm, so it isn't `instanceof Error` here.
        if (!(typeof e === "object" && e !== null && "code" in e && e.code === "ERR_SCRIPT_EXECUTION_TIMEOUT")) throw e;
        timedOut = true;
      }
      this.spent += performance.now() - t0;
    }
    return { matched: this.st.out, tested: this.st.done, timedOut };
  }
}

interface GrepResult {
  matches: { line: number; text: string }[];
  total: number;
  lines: number;
  /** Set when the regex time budget ran out: `lines` is then how many lines were searched. */
  stoppedEarly: boolean;
}

/**
 * Matching lines with line numbers. Lines end at \n, \r or \r\n (like readline). A line is never held
 * whole: only its first MAX_MSG_CHARS characters are kept for output, and a plain match runs over the
 * line piece by piece, so a huge line (or a .gz that expands to one) can't exhaust memory. A regex
 * can't be matched piecewise, so it tests the first REGEX_LINE_CHARS characters of each line.
 */
async function grepLines(
  input: Readable,
  spec: MatchSpec,
  maxLines: number,
  binaryCheck: (() => Error) | null,
): Promise<GrepResult> {
  const fold = (s: string) => (spec.caseSensitive ? s : s.toLowerCase());
  const n = spec.regex ? "" : fold(spec.contains);
  const keep = Math.max(0, n.length - 1);
  const batcher = spec.regex ? new RegexBatcher(spec.regex) : null;
  const matches: { line: number; text: string }[] = [];
  let total = 0;
  let lineNo = 0;
  // The current line.
  let started = false;
  let head = "";
  let carry = "";
  let body = "";
  let matched = n.length === 0;
  let afterCR = false;
  let sniffed = 0;
  // Regex mode: finished lines waiting to be tested.
  let pending: { line: number; head: string; body: string }[] = [];
  let pendingChars = 0;
  let stoppedAt = 0;
  const decoder = new StringDecoder("utf8");

  const record = (line: number, h: string) => {
    total++;
    matches.push({ line, text: h.length > MAX_MSG_CHARS ? h.slice(0, MAX_MSG_CHARS) + "…[truncated]" : h });
    trimTo(matches, maxLines);
  };
  const flush = () => {
    if (!batcher || !pending.length || stoppedAt) return;
    const r = batcher.test(pending.map((p) => p.body));
    for (const i of r.matched) record(pending[i].line, pending[i].head);
    if (r.timedOut) stoppedAt = pending[r.tested]?.line ?? lineNo + 1;
    pending = [];
    pendingChars = 0;
  };
  const add = (piece: string) => {
    if (!piece) return;
    started = true;
    if (head.length <= MAX_MSG_CHARS) head += piece.slice(0, MAX_MSG_CHARS + 1 - head.length);
    if (batcher) {
      if (body.length < REGEX_LINE_CHARS) body += piece.slice(0, REGEX_LINE_CHARS - body.length);
    } else if (!matched) {
      const hay = carry + fold(piece);
      if (hay.includes(n)) matched = true;
      else carry = keep ? hay.slice(-keep) : "";
    }
  };
  const endLine = () => {
    lineNo++;
    if (batcher) {
      pending.push({ line: lineNo, head, body });
      pendingChars += body.length;
      if (pending.length >= REGEX_BATCH_LINES || pendingChars >= REGEX_BATCH_CHARS) flush();
    } else if (matched) record(lineNo, head);
    started = false;
    head = "";
    carry = "";
    body = "";
    matched = n.length === 0;
  };
  const feed = (str: string) => {
    let i = 0;
    if (afterCR && str.startsWith("\n")) i = 1;
    afterCR = false;
    while (i < str.length && !stoppedAt) {
      const cr = str.indexOf("\r", i);
      const lf = str.indexOf("\n", i);
      const br = cr === -1 ? lf : lf === -1 ? cr : Math.min(cr, lf);
      if (br === -1) {
        add(str.slice(i));
        return;
      }
      add(str.slice(i, br));
      endLine();
      i = br + 1;
      if (str[br] === "\r") {
        if (i === str.length) afterCR = true;
        else if (str[i] === "\n") i++;
      }
    }
  };

  for await (const c of input) {
    const b: Buffer = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
    if (binaryCheck && sniffed < BINARY_SNIFF_BYTES) {
      if (b.subarray(0, BINARY_SNIFF_BYTES - sniffed).includes(0)) throw binaryCheck();
      sniffed += b.length;
    }
    feed(decoder.write(b));
    // Leaving the loop destroys the stream, which closes the file.
    if (stoppedAt) break;
  }
  if (!stoppedAt) {
    feed(decoder.end());
    if (started) endLine();
    flush();
  }
  return {
    matches: matches.slice(-maxLines),
    total,
    lines: stoppedAt ? stoppedAt - 1 : lineNo,
    stoppedEarly: stoppedAt > 0,
  };
}

/** A short suggestion for when nothing matched. */
function noMatchHint(spec: MatchSpec): string {
  const tips: string[] = [];
  if (spec.caseSensitive) tips.push("Matching was case-sensitive; try case_sensitive: false.");
  if (spec.regex) tips.push("Check the pattern's escaping (e.g. \\. for a literal dot).");
  else if (/[|*+?^$\\[\]()]/.test(spec.contains)) tips.push("`contains` was matched literally; set regex: true to use it as a pattern.");
  else tips.push('Try another spelling, or regex: true for alternatives (e.g. "error|fail").');
  return tips.join(" ");
}

/** How many bytes at the start of `b` are the tail of a UTF-8 character that began before it. */
function partialCharAtStart(b: Buffer): number {
  let i = 0;
  while (i < 3 && i < b.length && (b[i] & 0xc0) === 0x80) i++;
  return i;
}

/** How many bytes at the end of `b` are an incomplete UTF-8 character (the rest of it comes after). */
function partialCharAtEnd(b: Buffer): number {
  for (let back = 1; back <= Math.min(4, b.length); back++) {
    const byte = b[b.length - back];
    if ((byte & 0xc0) === 0x80) continue; // continuation byte: keep looking for the lead byte
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return need > back ? back : 0;
  }
  return 0;
}

server.registerTool(
  "read_log_file",
  {
    title: "Read a log file",
    description:
      "Read a file from ~/Library/Logs, /Library/Logs or /var/log. By default returns the end of the file (newest lines). " +
      "Use `offset` (bytes) to page from a position, or `contains` to get matching lines from the whole file. .gz and .bz2 files are decompressed.",
    inputSchema: {
      path: z.string().min(1, "path must not be empty").describe("Absolute path, as returned by list_log_files"),
      offset: z.number().int().min(0).optional().describe("Byte offset to start at. Omit to read the tail of the file"),
      max_bytes: z.number().int().min(1000).max(500_000).default(40_000),
      contains: z.string().optional().describe("Returns matching lines with line numbers. A substring unless `regex`"),
      regex: z
        .boolean()
        .default(false)
        .describe("Treat `contains` as a JavaScript regex (case-insensitive unless case_sensitive). Tests the first 64K characters of each line; stops after 10 s of matching"),
      case_sensitive: z.boolean().default(false).describe("For `contains`"),
      max_lines: z.number().int().min(1).max(5000).default(200).describe("With `contains`: keep the last N matches"),
    },
  },
  async (a) => {
    try {
      // An empty `contains` is no filter, like the other tools' empty filters.
      const contains = a.contains === "" ? undefined : a.contains;
      let regex: RegExp | null = null;
      if (a.regex && contains !== undefined) {
        try {
          regex = new RegExp(contains, a.case_sensitive ? "" : "i");
        } catch (e) {
          throw new Error(`Invalid regex in \`contains\`: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const { real, size } = await resolveLogFile(a.path);
      const compression = compressionOf(real);
      if (compression && size > MAX_GZ_BYTES) throw new Error(`Compressed file is too large (${size} bytes)`);
      if (!compression && (await looksBinary(real))) throw binaryError(a.path);

      if (contains !== undefined) {
        const spec: MatchSpec = { contains, regex, caseSensitive: a.case_sensitive };
        const r = await grepLines(openText(real, compression), spec, a.max_lines, compression ? () => binaryError(a.path) : null);
        return ok({
          path: real,
          size,
          match: { contains, regex: a.regex, case_sensitive: a.case_sensitive },
          lines: r.lines,
          total_matches: r.total,
          returned: r.matches.length,
          ...(r.stoppedEarly
            ? {
                stopped_early: true,
                reason:
                  `The regex used up its ${REGEX_BUDGET_MS / 1000} s matching budget on line ${r.lines + 1}; ` +
                  (r.lines ? `only lines 1–${r.lines} were searched. ` : "no line was searched in full. ") +
                  "Simplify the pattern (avoid nested quantifiers like (a+)+).",
              }
            : {}),
          ...(r.total === 0 && r.lines > 0 ? { hint: noMatchHint(spec) } : {}),
          matches: r.matches,
        });
      }

      let data: Buffer;
      let total: number;
      let start: number;
      if (compression) {
        // Keep only the bytes that will be shown: [offset, offset + max_bytes), or the last max_bytes.
        const want = a.max_bytes;
        const kept: Buffer[] = [];
        let keptBytes = 0;
        let sniff = Buffer.alloc(0);
        let n = 0;
        for await (const c of openText(real, compression)) {
          const b: Buffer = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
          if (sniff.length < BINARY_SNIFF_BYTES) {
            sniff = Buffer.concat([sniff, b.subarray(0, BINARY_SNIFF_BYTES - sniff.length)]);
            if (sniff.includes(0)) throw binaryError(a.path);
          }
          const chunkStart = n;
          n += b.length;
          if (n > MAX_GUNZIPPED_BYTES) {
            throw new Error(`Decompressed file is over ${MAX_GUNZIPPED_BYTES} bytes; use \`contains\` to search it instead`);
          }
          if (a.offset === undefined) {
            kept.push(b);
            keptBytes += b.length;
            while (kept.length > 1 && keptBytes - kept[0].length >= want) keptBytes -= kept.shift()?.length ?? 0;
          } else {
            const from = Math.max(a.offset, chunkStart);
            const to = Math.min(a.offset + want, n);
            if (from < to) kept.push(b.subarray(from - chunkStart, to - chunkStart));
          }
        }
        total = n;
        if (a.offset !== undefined && a.offset > 0 && a.offset >= total) throw pastEnd(a.offset, total, " uncompressed");
        const all = Buffer.concat(kept);
        start = a.offset ?? Math.max(0, total - want);
        data = a.offset === undefined ? all.subarray(all.length - (total - start)) : all;
      } else {
        total = size;
        start = a.offset ?? Math.max(0, total - a.max_bytes);
        if (start > 0 && start >= total) throw pastEnd(start, total, "");
        const fh = await fs.open(real, "r");
        try {
          const b = Buffer.alloc(Math.max(0, Math.min(a.max_bytes, total - start)));
          const { bytesRead } = await fh.read(b, 0, b.length, start);
          data = b.subarray(0, bytesRead);
        } finally {
          await fh.close();
        }
      }
      // Don't cut a multi-byte character in half at either edge of the page (it would show as U+FFFD);
      // the next/previous offsets then start on a character boundary too.
      if (start > 0) {
        const skip = partialCharAtStart(data);
        data = data.subarray(skip);
        start += skip;
      }
      if (start + data.length < total) data = data.subarray(0, data.length - partialCharAtEnd(data));
      const end = start + data.length;
      const nav = [
        start > 0 ? `previous: offset ${Math.max(0, start - a.max_bytes)}` : null,
        end < total ? `next: offset ${end}` : null,
      ].filter((x): x is string => x !== null);
      return text(
        `# ${real} (${total} bytes${compression ? " uncompressed" : ""}, showing bytes ${start}–${end}${nav.length ? `; ${nav.join(", ")}` : ""})\n\n` +
          data.toString("utf8"),
      );
    } catch (e) {
      return fail(e);
    }
  },
);
