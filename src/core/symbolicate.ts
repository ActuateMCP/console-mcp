/**
 * Symbolicate `.ips` crash reports with dSYMs, like Xcode does for the user's own apps.
 *
 * Fills in missing `symbol` / `symbolLocation` / `sourceFile` / `sourceLine` on backtrace
 * frames using `atos`, matching images to dSYMs by UUID (`dwarfdump --uuid`), from paths the
 * caller gives and/or Spotlight (`mdfind com_apple_xcode_dsym_uuids == ...`).
 * The result is still an .ips document, so formatIps() renders it. Never throws.
 */
import { execFile } from "node:child_process";
import { type Dirent, promises as fs, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { track } from "./children.js";

export interface SymbolicationImage {
  name: string;
  uuid: string;
  dsym?: string;
  status: "symbolicated" | "no_dsym" | "failed" | "not_needed";
  frames: number;
  error?: string;
  /** Frames of a non-system image that have function names but no file:line, and no dSYM was found to add them. */
  missing_lines?: number;
  /** dSYMs from dsym_paths for a binary of this name but another UUID (another build): "<path> <UUID>". */
  mismatch?: string[];
  /** Apple's code (by path or bundle ID), which has no dSYM to find. */
  system?: true;
}

export interface SymbolicationResult {
  text: string;
  images: SymbolicationImage[];
  /** Set when the report is an .ips crash report with backtraces (the only kind that can be symbolicated). */
  crash?: true;
  /** dSYMs from dsym_paths that match no image in the report, when none of them did: "<path> <UUID>". */
  unmatched_dsyms?: string[];
}

type JsonObject = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Lossless JSON (mirrors core/ips.ts: integers above 2^53 become BigInt)
// ---------------------------------------------------------------------------

interface ReviverContext {
  source?: string;
}

// Node >= 21 passes the literal source to revivers; on older Node, big integers are flagged as lossy.
const INTEGER_SOURCE = /^-?\d+$/;

function parseLossless(text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  let lossy = false;
  const reviver = (_key: string, value: unknown, context?: ReviverContext): unknown => {
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      if (context === undefined || typeof context.source !== "string") lossy = true;
      else if (INTEGER_SOURCE.test(context.source)) return BigInt(context.source);
      // Otherwise the literal was written as a float (e.g. 1.5e300): a double is exact for it.
    }
    return value;
  };
  try {
    const value: unknown = JSON.parse(text, reviver);
    if (lossy) return { ok: false, reason: "report has 64-bit integers this Node version can't parse exactly (needs Node >= 21)" };
    return { ok: true, value };
  } catch {
    return { ok: false, reason: "body is not valid JSON" };
  }
}

function serialize(v: unknown, indent: string): string {
  const next = indent + "  ";
  if (v === null || v === undefined) return "null";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) {
    if (v.length === 0) return "[]";
    return "[\n" + v.map((item) => next + serialize(item, next)).join(",\n") + "\n" + indent + "]";
  }
  if (isObject(v)) {
    const keys = Object.keys(v);
    if (keys.length === 0) return "{}";
    return "{\n" + keys.map((k) => next + JSON.stringify(k) + " : " + serialize(v[k], next)).join(",\n") + "\n" + indent + "}";
  }
  return "null";
}

// ---------------------------------------------------------------------------
// Accessors
// ---------------------------------------------------------------------------

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function getArr(o: JsonObject, key: string): unknown[] {
  const v = o[key];
  return Array.isArray(v) ? v : [];
}

function getStr(o: JsonObject, key: string): string | undefined {
  const v = o[key];
  return typeof v === "string" ? v : undefined;
}

function getBig(o: JsonObject, key: string): bigint | undefined {
  const v = o[key];
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  return undefined;
}

const U64 = (1n << 64n) - 1n;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

const hex = (v: bigint): string => "0x" + (v & U64).toString(16);

// ---------------------------------------------------------------------------
// Running tools
// ---------------------------------------------------------------------------

interface ExecResult {
  stdout: string;
  stderr: string;
  error?: string;
  timedOut?: boolean;
}

function run(bin: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    track(
      execFile(bin, args, { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr });
        const tool = bin === XCRUN && args[0] !== undefined ? args[0] : path.basename(bin);
        // err.message starts with the whole command line (up to hundreds of paths/addresses), so don't use it.
        const timedOut = err.killed === true && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        let error: string;
        if (timedOut) error = `${tool} timed out after ${timeoutMs / 1000} s`;
        else if (err.code === "ENOENT" || err.code === "EACCES") error = `${tool} could not be run: ${err.code} ${bin}`;
        else error = stderr.trim().split("\n").slice(-3).join(" ") ||
            (typeof err.code === "number" ? `${tool} exited with code ${err.code}` : `${tool} failed (${err.code ?? err.signal ?? "unknown error"})`);
        resolve({ stdout, stderr, error, ...(timedOut ? { timedOut: true } : {}) });
      }),
    );
  });
}

const XCRUN = process.env.CONSOLE_MCP_XCRUN ?? "/usr/bin/xcrun";
const MDFIND = "/usr/bin/mdfind";

/** Run `fn` over `items` with at most `limit` in flight. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let i = 0;
  const worker = async (): Promise<void> => {
    while (i < items.length) {
      const n = i++;
      out[n] = await fn(items[n]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ---------------------------------------------------------------------------
// dSYM discovery
// ---------------------------------------------------------------------------

interface DebugFile {
  /** File to give atos: the DWARF file inside a .dSYM, or a Mach-O with debug info. */
  file: string;
  /** Slice architecture from dwarfdump, e.g. arm64, arm64e, x86_64. */
  arch: string;
  /** What to show the user: the .dSYM bundle when there is one. */
  display: string;
  fromDsym: boolean;
}

const SEARCH_MAX_DEPTH = 12;
const SEARCH_MAX_DIRS = 20_000;
const SEARCH_MAX_CANDIDATES = 2_000;
const SKIP_DIRS = new Set(["node_modules", ".git", ".svn", ".hg"]);

function isBundle(p: string, ext: string): boolean {
  return p.toLowerCase().endsWith(ext);
}

/**
 * Turn user-given paths (dSYM bundles, folders, .xcarchive bundles, Mach-O files) into
 * candidates for `dwarfdump --uuid`. Folder searches are bounded and don't follow symlinks.
 */
async function collectCandidates(inputs: string[], errors: string[]): Promise<string[]> {
  const found = new Set<string>();
  let dirsVisited = 0;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > SEARCH_MAX_DEPTH || dirsVisited >= SEARCH_MAX_DIRS || found.size >= SEARCH_MAX_CANDIDATES) return;
    dirsVisited++;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      if (isBundle(e.name, ".dsym")) {
        if (found.size < SEARCH_MAX_CANDIDATES) found.add(p);
      } else if (!SKIP_DIRS.has(e.name)) {
        await walk(p, depth + 1);
      }
    }
  };

  for (const input of inputs) {
    const p = path.resolve(input === "~" ? os.homedir() : input.startsWith("~/") ? path.join(os.homedir(), input.slice(2)) : input);
    let st: Stats;
    try {
      st = await fs.stat(p);
    } catch {
      errors.push(`dSYM path not found: ${input}`);
      continue;
    }
    if (st.isDirectory()) {
      if (isBundle(p, ".dsym")) found.add(p);
      else await walk(p, 0); // plain folders and .xcarchive bundles (dSYMs live in <archive>/dSYMs)
    } else if (st.isFile()) {
      found.add(p); // a Mach-O with debug info, or the DWARF file itself
    }
  }
  if (dirsVisited >= SEARCH_MAX_DIRS || found.size >= SEARCH_MAX_CANDIDATES) {
    errors.push(`dSYM folder search stopped early (limit ${SEARCH_MAX_DIRS} folders / ${SEARCH_MAX_CANDIDATES} dSYMs); pass narrower dsym_paths`);
  }
  return [...found];
}

const UUID_LINE = /^UUID: ([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}) \(([^)]+)\) (.+)$/;

/** Index candidates by UUID (uppercase) via `xcrun dwarfdump --uuid`; handles universal files. */
async function indexByUuid(candidates: string[], index: Map<string, DebugFile[]>, errors: string[]): Promise<void> {
  const chunks: string[][] = [];
  for (let i = 0; i < candidates.length; i += 100) chunks.push(candidates.slice(i, i + 100));
  const dump = (files: string[]): Promise<ExecResult> => run(XCRUN, ["dwarfdump", "--uuid", ...files], 120_000);
  const perChunk = await mapLimit(chunks, 4, async (chunk): Promise<Array<{ files: string[]; r: ExecResult }>> => {
    const r = await dump(chunk);
    if (r.error === undefined || r.timedOut === true || chunk.length === 1) return [{ files: chunk, r }];
    // dwarfdump stops at the first file it can't read, so the rest of the chunk was never looked at: one at a time instead.
    return mapLimit(chunk, 4, async (file) => ({ files: [file], r: await dump([file]) }));
  });
  const failed: string[] = [];
  for (const { files, r } of perChunk.flat()) {
    let matched = 0;
    for (const line of r.stdout.split("\n")) {
      const m = UUID_LINE.exec(line.trim());
      if (m === null) continue;
      matched++;
      const file = m[3];
      const dsymAt = file.toLowerCase().lastIndexOf(".dsym/contents/resources/dwarf/");
      const entry: DebugFile = {
        file,
        arch: m[2],
        display: dsymAt >= 0 ? file.slice(0, dsymAt + ".dsym".length) : file,
        fromDsym: dsymAt >= 0,
      };
      const key = m[1].toUpperCase();
      const list = index.get(key) ?? [];
      if (!list.some((d) => d.file === entry.file && d.arch === entry.arch)) list.push(entry);
      index.set(key, list);
    }
    if (matched === 0 && r.error !== undefined) failed.push(`${files.length > 1 ? `${files.length} files` : files[0]}: ${r.error}`);
  }
  if (failed.length > 0) {
    errors.push(`dwarfdump failed on ${failed.slice(0, 3).join("; ")}${failed.length > 3 ? ` and ${failed.length - 3} more` : ""}`);
  }
}

/** One Spotlight query for all UUIDs; returns the .dSYM / .xcarchive paths it knows. */
async function spotlight(uuids: string[], errors: string[]): Promise<string[]> {
  if (uuids.length === 0) return [];
  const query = uuids.map((u) => `com_apple_xcode_dsym_uuids == "${u}"`).join(" || ");
  const r = await run(MDFIND, [query], 30_000);
  if (r.error !== undefined && r.stdout.trim() === "") {
    errors.push(`Spotlight (mdfind) failed: ${r.error}`);
    return [];
  }
  return r.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
}

// ---------------------------------------------------------------------------
// atos / nm / otool
// ---------------------------------------------------------------------------

interface Resolved {
  symbol?: string;
  /** Offset from the symbol start, relative to the address that was looked up. */
  offset?: bigint;
  file?: string;
  line?: number;
}

/** Parse one atos output line, e.g. `main (in fz) (fz.c:75)` or `walk (in fz) + 148`. */
export function parseAtosLine(line: string, binaryName: string): Resolved | undefined {
  const s = line.trim();
  if (s === "" || /^0x[0-9a-fA-F]+(\s|$)/.test(s)) return undefined; // unresolved address
  let symbol: string;
  let rest: string;
  const marker = ` (in ${binaryName})`;
  const at = s.lastIndexOf(marker);
  if (at > 0) {
    symbol = s.slice(0, at);
    rest = s.slice(at + marker.length).trim();
  } else {
    const m = /^(.*) \(in [^)]*\)(.*)$/.exec(s);
    if (m === null) return undefined;
    symbol = m[1];
    rest = m[2].trim();
  }
  if (symbol === "") return undefined;
  const out: Resolved = { symbol };
  const fileLine = /^\((.+):(\d+)\)$/.exec(rest);
  const plus = /^\+ (\d+)$/.exec(rest);
  if (fileLine !== null) {
    out.file = fileLine[1];
    out.line = Number(fileLine[2]);
  } else if (plus !== null) {
    out.offset = BigInt(plus[1]);
  }
  return out;
}

/** __TEXT vmaddr and sorted function starts, to compute `symbolLocation` when atos prints file:line instead of `+ N`. */
async function symbolStarts(dbg: DebugFile): Promise<{ textVm: bigint; starts: bigint[] } | undefined> {
  const [nm, otool] = await Promise.all([
    run(XCRUN, ["nm", "-n", "--defined-only", "-arch", dbg.arch, dbg.file], 60_000),
    run(XCRUN, ["otool", "-l", "-arch", dbg.arch, dbg.file], 60_000),
  ]);
  const seg = /segname __TEXT\s+vmaddr (0x[0-9a-fA-F]+)/.exec(otool.stdout);
  if (seg === null) return undefined;
  const starts: bigint[] = [];
  for (const line of nm.stdout.split("\n")) {
    const m = /^([0-9a-fA-F]+) ([tT]) /.exec(line);
    if (m !== null) starts.push(BigInt("0x" + m[1]));
  }
  if (starts.length === 0) return undefined;
  starts.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { textVm: BigInt(seg[1]), starts };
}

function startAtOrBefore(starts: bigint[], addr: bigint): bigint | undefined {
  let lo = 0;
  let hi = starts.length - 1;
  let best: bigint | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= addr) {
      best = starts[mid];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

interface FrameRef {
  frame: JsonObject;
  offset: bigint;
  /** Return addresses (every frame but a thread's first) are looked up at address - 1, like Xcode. */
  lookupAdjust: bigint;
  needsSymbol: boolean;
}

function frameLists(body: JsonObject): unknown[][] {
  const lists: unknown[][] = [];
  for (const t of getArr(body, "threads")) if (isObject(t)) lists.push(getArr(t, "frames"));
  lists.push(getArr(body, "lastExceptionBacktrace"));
  return lists;
}

const SYSTEM_PREFIXES = ["/System/", "/usr/lib/", "/usr/libexec/", "/usr/bin/", "/usr/sbin/", "/bin/", "/sbin/", "/Library/Apple/"];
/** Apple's own code elsewhere: simulator runtimes (often redacted to /Volumes/VOLUME/*) and cryptexes. */
const SYSTEM_PATHS = /\/RuntimeRoot\/|^\/Library\/Developer\/CoreSimulator\/|^\/Volumes\/VOLUME\/\*\/|\/Cryptexes\//;

/** Whether an image is Apple's (no dSYM will ever be found for it): by path, or by a com.apple. bundle ID. */
function isSystemImage(p: string | undefined, bundleId: string | undefined): boolean {
  if (bundleId?.startsWith("com.apple.")) return true;
  return p !== undefined && (SYSTEM_PREFIXES.some((s) => p.startsWith(s)) || SYSTEM_PATHS.test(p));
}

function cpuArch(cpuType: string | undefined): string | undefined {
  switch (cpuType) {
    case "ARM-64":
      return "arm64";
    case "ARM64E":
    case "ARM-64E":
      return "arm64e";
    case "X86-64":
      return "x86_64";
    case "ARM":
      return "armv7";
    case "ARM64_32":
    case "ARM-64_32":
      return "arm64_32";
    default:
      return undefined;
  }
}

interface ImageWork {
  index: number;
  name: string;
  uuid: string;
  base: bigint;
  arch?: string;
  system: boolean;
  refs: FrameRef[];
}

/** Pick the debug file for an image: prefer real dSYMs, then the report's arch. */
function pickDebugFile(list: DebugFile[] | undefined, arch: string | undefined): DebugFile | undefined {
  if (list === undefined || list.length === 0) return undefined;
  const ranked = [...list].sort((a, b) => Number(b.fromDsym) - Number(a.fromDsym) || Number(b.arch === arch) - Number(a.arch === arch));
  return ranked[0];
}

async function symbolicateImage(img: ImageWork, dbg: DebugFile): Promise<{ filled: number; error?: string }> {
  const lookup = img.refs.map((r) => (img.base + r.offset - r.lookupAdjust) & U64);
  const binaryName = path.basename(dbg.file);
  const lines: string[] = [];
  for (let i = 0; i < lookup.length; i += 400) {
    const chunk = lookup.slice(i, i + 400);
    const r = await run(XCRUN, ["atos", "-arch", dbg.arch, "-o", dbg.file, "-l", hex(img.base), ...chunk.map(hex)], 120_000);
    const out = r.stdout.split("\n");
    if (out.length > 0 && out[out.length - 1] === "") out.pop();
    if (out.length !== chunk.length) {
      return { filled: 0, error: `atos returned ${out.length} line(s) for ${chunk.length} address(es)${r.error !== undefined ? `: ${r.error}` : ""}` };
    }
    lines.push(...out);
  }

  const resolved = lines.map((l) => parseAtosLine(l, binaryName));
  let starts: { textVm: bigint; starts: bigint[] } | undefined;
  if (resolved.some((r) => r !== undefined && r.offset === undefined)) starts = await symbolStarts(dbg);

  let filled = 0;
  img.refs.forEach((ref, i) => {
    const res = resolved[i];
    if (res === undefined || res.symbol === undefined) return;
    const f = ref.frame;
    let changed = false;
    if (f["symbol"] === undefined) {
      f["symbol"] = res.symbol;
      changed = true;
      let loc: bigint | undefined;
      if (res.offset !== undefined) loc = res.offset + ref.lookupAdjust;
      else if (starts !== undefined) {
        const unslid = starts.textVm + ref.offset;
        const start = startAtOrBefore(starts.starts, unslid - ref.lookupAdjust);
        if (start !== undefined) loc = unslid - start;
      }
      if (loc !== undefined && loc >= 0n) f["symbolLocation"] = Number.isSafeInteger(Number(loc)) ? Number(loc) : loc;
    }
    // Line 0 is DWARF's "no source location" (compiler-generated code), so it adds nothing.
    if (res.file !== undefined && res.line !== undefined && res.line > 0 && f["sourceFile"] === undefined) {
      f["sourceFile"] = res.file;
      f["sourceLine"] = res.line;
      changed = true;
    }
    if (changed) filled++;
  });
  return { filled };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function symbolicateIps(raw: string, opts: { dsymPaths?: string[]; spotlight?: boolean }): Promise<SymbolicationResult> {
  try {
    return await symbolicateUnsafe(raw, opts);
  } catch {
    return { text: raw, images: [] };
  }
}

async function symbolicateUnsafe(raw: string, opts: { dsymPaths?: string[]; spotlight?: boolean }): Promise<SymbolicationResult> {
  const unchanged: SymbolicationResult = { text: raw, images: [] };
  const nl = raw.indexOf("\n");
  if (nl < 0) return unchanged;
  const headerLine = raw.slice(0, nl);
  if (!headerLine.replace(/^﻿/, "").trim().startsWith("{")) return unchanged;
  const header = parseLossless(headerLine.replace(/^﻿/, ""));
  if (!header.ok || !isObject(header.value)) return unchanged;
  const bodyText = raw.slice(nl + 1).trim();
  if (!bodyText.startsWith("{")) return unchanged;
  const parsed = parseLossless(bodyText);
  if (!parsed.ok || !isObject(parsed.value)) return unchanged;
  const body = parsed.value;
  if (!Array.isArray(body["threads"]) || !Array.isArray(body["usedImages"])) return unchanged;

  // Group frames by image.
  const usedImages = getArr(body, "usedImages");
  const defaultArch = cpuArch(getStr(body, "cpuType"));
  const work = new Map<number, ImageWork>();
  for (const list of frameLists(body)) {
    list.forEach((rawFrame, i) => {
      if (!isObject(rawFrame)) return;
      const idx = getBig(rawFrame, "imageIndex");
      const offset = getBig(rawFrame, "imageOffset");
      if (idx === undefined || offset === undefined || idx < 0n || idx >= BigInt(usedImages.length)) return;
      const n = Number(idx);
      const imgRaw = usedImages[n];
      if (!isObject(imgRaw)) return;
      let img = work.get(n);
      if (img === undefined) {
        const p = getStr(imgRaw, "path");
        img = {
          index: n,
          name: getStr(imgRaw, "name") ?? (p !== undefined ? path.basename(p) : "???"),
          uuid: (getStr(imgRaw, "uuid") ?? "").toUpperCase(),
          base: getBig(imgRaw, "base") ?? 0n,
          arch: getStr(imgRaw, "arch") ?? defaultArch,
          system: isSystemImage(p, getStr(imgRaw, "CFBundleIdentifier")),
          refs: [],
        };
        work.set(n, img);
      }
      img.refs.push({
        frame: rawFrame,
        offset,
        lookupAdjust: i > 0 ? 1n : 0n,
        needsSymbol: rawFrame["symbol"] === undefined,
      });
    });
  }

  const images = [...work.values()].sort((a, b) => a.index - b.index);
  const hasUuid = (img: ImageWork): boolean => /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(img.uuid) && img.uuid !== ZERO_UUID;
  const missingSymbols = (img: ImageWork): number => img.refs.filter((r) => r.needsSymbol).length;
  const missingLines = (img: ImageWork): number => img.refs.filter((r) => r.frame["sourceFile"] === undefined).length;

  // dSYMs from the caller's paths.
  const errors: string[] = [];
  const index = new Map<string, DebugFile[]>();
  if (opts.dsymPaths !== undefined && opts.dsymPaths.length > 0) {
    await indexByUuid(await collectCandidates(opts.dsymPaths, errors), index, errors);
  }
  // What the caller's paths hold, to tell "wrong build" (same binary name, other UUID) from "not found".
  const given: Array<{ uuid: string; name: string; label: string }> = [];
  for (const [uuid, list] of index) {
    for (const d of list) {
      const label = `${d.display} <${uuid}>`;
      if (!given.some((g) => g.label === label)) given.push({ uuid, name: path.basename(d.file).toLowerCase(), label });
    }
  }
  const mismatchOf = (img: ImageWork): string[] | undefined => {
    const other = given.filter((g) => g.uuid !== img.uuid && g.name === img.name.toLowerCase()).map((g) => g.label);
    return other.length > 0 ? other : undefined;
  };

  // Spotlight for images that still need a dSYM: anything missing symbols, plus
  // non-system images missing file:line (system images never ship dSYMs).
  if (opts.spotlight !== false) {
    const want = images
      .filter((img) => hasUuid(img) && !index.has(img.uuid))
      .filter((img) => missingSymbols(img) > 0 || (!img.system && missingLines(img) > 0))
      .map((img) => img.uuid);
    const hits = await spotlight([...new Set(want)], errors);
    if (hits.length > 0) await indexByUuid(await collectCandidates(hits, []), index, errors);
  }

  const results: SymbolicationImage[] = await mapLimit(images, 4, async (img): Promise<SymbolicationImage> => {
    const base = { name: img.name, uuid: img.uuid, ...(img.system ? { system: true as const } : {}) };
    const needSym = missingSymbols(img);
    const needLines = missingLines(img);
    const dbg = hasUuid(img) ? pickDebugFile(index.get(img.uuid), img.arch) : undefined;
    if (needSym === 0 && (needLines === 0 || dbg === undefined)) {
      const lines = !img.system && needLines > 0 && hasUuid(img) ? { missing_lines: needLines, mismatch: mismatchOf(img) } : {};
      return { ...base, status: "not_needed", frames: img.refs.length, ...lines };
    }
    if (!hasUuid(img)) {
      return { ...base, status: "no_dsym", frames: needSym, error: "the report has no UUID for this image, so no dSYM can be matched" };
    }
    if (dbg === undefined) {
      return { ...base, status: "no_dsym", frames: needSym, mismatch: mismatchOf(img) };
    }
    const r = await symbolicateImage(img, dbg);
    if (r.error !== undefined) return { ...base, dsym: dbg.display, status: "failed", frames: needSym, error: r.error };
    if (r.filled === 0) {
      return needSym > 0
        ? { ...base, dsym: dbg.display, status: "failed", frames: needSym, error: `atos resolved none of ${img.refs.length} address(es) with ${dbg.file}` }
        : { ...base, dsym: dbg.display, status: "not_needed", frames: img.refs.length };
    }
    return { ...base, dsym: dbg.display, status: "symbolicated", frames: r.filled };
  });

  if (errors.length > 0) {
    // Surface discovery problems on the images that ended up without a dSYM.
    const msg = errors.join("; ");
    for (const r of results) if (r.status === "no_dsym" && r.error === undefined) r.error = msg;
  }

  const uuids = new Set(images.map((img) => img.uuid));
  const unmatched = given.some((g) => uuids.has(g.uuid)) ? [] : given.map((g) => g.label);
  const extra = unmatched.length > 0 ? { unmatched_dsyms: unmatched } : {};
  if (!results.some((r) => r.status === "symbolicated")) return { text: raw, images: results, crash: true, ...extra };
  const trailing = raw.endsWith("\n") ? "\n" : "";
  return { text: headerLine + "\n" + serialize(body, "") + trailing, images: results, crash: true, ...extra };
}
