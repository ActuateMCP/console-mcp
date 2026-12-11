// Converts macOS/iOS `.ips` diagnostic reports (JSON) into the readable text
// layout shown by Console.app / Xcode. Self-contained; never throws.

export interface FormattedReport {
  text: string;
  format: "readable" | "raw";
  bugType?: string;
  note?: string;
}

type JsonObject = Record<string, unknown>;

interface ReviverContext {
  source?: string;
}

// ---------------------------------------------------------------------------
// JSON parsing (lossless for 64-bit integers where the runtime supports it)
// ---------------------------------------------------------------------------

const INTEGER_SOURCE = /^-?\d+$/;

// Node >= 21 passes a third `context` argument carrying the literal source
// text, which lets us keep register values / addresses above 2^53 exact.
function reviver(_key: string, value: unknown, context?: ReviverContext): unknown {
  if (
    typeof value === "number" &&
    !Number.isSafeInteger(value) &&
    context !== undefined &&
    typeof context.source === "string" &&
    INTEGER_SOURCE.test(context.source)
  ) {
    return BigInt(context.source);
  }
  return value;
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    const value: unknown = JSON.parse(text, reviver);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------
// Type guards and accessors
// ---------------------------------------------------------------------------

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function getObj(o: JsonObject, key: string): JsonObject | undefined {
  const v = o[key];
  return isObject(v) ? v : undefined;
}

function getArr(o: JsonObject, key: string): unknown[] {
  const v = o[key];
  return Array.isArray(v) ? v : [];
}

function getStr(o: JsonObject | undefined, key: string): string | undefined {
  if (o === undefined) return undefined;
  const v = o[key];
  if (typeof v === "string") return v;
  return undefined;
}

/** String-ish: strings plus numbers/bigints/booleans rendered as text. */
function getText(o: JsonObject | undefined, key: string): string | undefined {
  if (o === undefined) return undefined;
  const v = o[key];
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") return String(v);
  return undefined;
}

function toBig(v: unknown): bigint | undefined {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isFinite(v) && Number.isInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^(0x[0-9a-fA-F]+|-?\d+)$/.test(v)) {
    try {
      return BigInt(v);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function getBig(o: JsonObject | undefined, key: string): bigint | undefined {
  if (o === undefined) return undefined;
  return toBig(o[key]);
}

function getBool(o: JsonObject | undefined, key: string): boolean | undefined {
  if (o === undefined) return undefined;
  const v = o[key];
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  return undefined;
}

function objects(list: unknown[]): JsonObject[] {
  return list.filter(isObject);
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

const U64 = (1n << 64n) - 1n;

function hex(v: bigint, minDigits = 0): string {
  const u = v < 0n ? BigInt.asUintN(64, v) : v;
  return "0x" + u.toString(16).padStart(minDigits, "0");
}

function field(label: string, value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  return (label + ":").padEnd(23) + value;
}

function pushFields(out: string[], entries: Array<[string, string | undefined]>): void {
  for (const [label, value] of entries) {
    const line = field(label, value);
    if (line !== undefined) out.push(line);
  }
}

function withPid(name: string | undefined, pid: bigint | undefined): string | undefined {
  if (name === undefined) return undefined;
  return pid === undefined ? name : `${name} [${pid}]`;
}

function prettyJson(v: unknown, indent = ""): string {
  const next = indent + "  ";
  if (v === null || v === undefined) return "null";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) {
    if (v.length === 0) return "[]";
    return "[\n" + v.map((item) => next + prettyJson(item, next)).join(",\n") + "\n" + indent + "]";
  }
  if (isObject(v)) {
    const keys = Object.keys(v);
    if (keys.length === 0) return "{}";
    return (
      "{\n" +
      keys.map((k) => next + JSON.stringify(k) + ": " + prettyJson(v[k], next)).join(",\n") +
      "\n" +
      indent +
      "}"
    );
  }
  return "null";
}

// ---------------------------------------------------------------------------
// Crash (bug_type 309) readable layout
// ---------------------------------------------------------------------------

interface ImageInfo {
  base: bigint;
  size: bigint;
  name: string;
  uuid?: string;
  path?: string;
  bundleId?: string;
  version?: string;
  arch?: string;
}

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}

function readImages(body: JsonObject): ImageInfo[] {
  return getArr(body, "usedImages").map((raw): ImageInfo => {
    const img = isObject(raw) ? raw : {};
    const path = getStr(img, "path");
    const short = getStr(img, "CFBundleShortVersionString");
    const build = getStr(img, "CFBundleVersion");
    let version: string | undefined;
    if (short !== undefined && build !== undefined && short !== build) version = `${short} (${build})`;
    else version = short ?? build;
    return {
      base: getBig(img, "base") ?? 0n,
      size: getBig(img, "size") ?? 0n,
      name: getStr(img, "name") ?? (path !== undefined ? basename(path) : "???"),
      uuid: getStr(img, "uuid"),
      path,
      bundleId: getStr(img, "CFBundleIdentifier"),
      version,
      arch: getStr(img, "arch"),
    };
  });
}

function formatFrame(frame: JsonObject, idx: number, images: ImageInfo[]): string {
  const imageIndex = getBig(frame, "imageIndex");
  const offset = getBig(frame, "imageOffset") ?? 0n;
  const image =
    imageIndex !== undefined && imageIndex >= 0n && imageIndex < BigInt(images.length)
      ? images[Number(imageIndex)]
      : undefined;
  const base = image?.base ?? 0n;
  const addr = (base + offset) & U64;
  const imageName = image?.name ?? "???";

  let desc: string;
  const symbol = getStr(frame, "symbol");
  if (symbol !== undefined) {
    const loc = getBig(frame, "symbolLocation");
    desc = loc !== undefined ? `${symbol} + ${loc}` : symbol;
  } else if (image !== undefined) {
    desc = `${hex(base)} + ${offset}`;
  } else {
    desc = "???";
  }
  const file = getStr(frame, "sourceFile");
  if (file !== undefined) {
    const line = getText(frame, "sourceLine");
    desc += line !== undefined ? ` (${file}:${line})` : ` (${file})`;
  }
  if (getBool(frame, "inline") === true) desc += " [inlined]";

  return `${String(idx).padEnd(4)}${imageName.padEnd(30)}\t${hex(addr).padStart(18)} ${desc}`;
}

/** Sorted numbers as "1-3, 5, 7-9". */
function ranges(ns: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < ns.length; i++) {
    let j = i;
    while (j + 1 < ns.length && ns[j + 1] === ns[j] + 1) j++;
    out.push(j > i ? `${ns[i]}-${ns[j]}` : String(ns[i]));
    i = j;
  }
  return out.join(", ");
}

function formatFrames(frames: unknown[], images: ImageInfo[]): string[] {
  return objects(frames).map((f, i) => formatFrame(f, i, images));
}

const ARM_TRAILING = ["fp", "lr", "sp", "pc", "cpsr", "far", "esr"];
const X86_ORDER = [
  "rax", "rbx", "rcx", "rdx", "rdi", "rsi", "rbp", "rsp",
  "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15",
  "rip", "rflags", "cr2",
];
const NARROW_REGS = new Set(["cpsr", "esr", "rflags"]);

function describeFlavor(flavor: string | undefined): string {
  switch (flavor) {
    case "ARM_THREAD_STATE64":
      return "ARM Thread State (64-bit)";
    case "ARM_THREAD_STATE":
      return "ARM Thread State (32-bit)";
    case "x86_THREAD_STATE":
    case "x86_THREAD_STATE64":
      return "X86 Thread State (64-bit)";
    case undefined:
      return "Thread State";
    default:
      return flavor;
  }
}

function formatThreadState(threadIndex: number, state: JsonObject): string[] {
  const regs: Array<{ label: string; text: string }> = [];
  const add = (label: string, raw: unknown): void => {
    const reg = isObject(raw) ? raw : undefined;
    const value = reg !== undefined ? getBig(reg, "value") : toBig(raw);
    if (value === undefined) return;
    let text = hex(value, NARROW_REGS.has(label) ? 8 : 16);
    const description = getStr(reg, "description");
    if (description !== undefined) text += " " + description;
    regs.push({ label, text });
  };

  const xs = getArr(state, "x");
  xs.forEach((r, i) => add(`x${i}`, r));
  const used = new Set<string>(["x", "flavor"]);
  const order = xs.length > 0 ? ARM_TRAILING : [...X86_ORDER, ...ARM_TRAILING];
  for (const key of order) {
    if (key in state) {
      add(key, state[key]);
      used.add(key);
    }
  }
  for (const key of Object.keys(state)) {
    if (!used.has(key)) add(key, state[key]);
  }
  if (regs.length === 0) return [];

  const out = [`Thread ${threadIndex} crashed with ${describeFlavor(getStr(state, "flavor"))}:`];
  for (let i = 0; i < regs.length; i += 4) {
    out.push(
      regs
        .slice(i, i + 4)
        .map((r) => `${r.label.padStart(4)}: ${r.text}`)
        .join("  ")
        .replace(/^/, "    "),
    );
  }
  return out;
}

function formatBinaryImage(img: ImageInfo): string {
  const end = img.size > 0n ? img.base + img.size - 1n : img.base;
  const ident = img.bundleId ?? img.name;
  const version = img.version !== undefined ? `(${img.version})` : "(*)";
  const uuid = img.uuid !== undefined ? `<${img.uuid}>` : "<?>";
  return `${hex(img.base).padStart(18)} - ${hex(end).padStart(18)} ${ident} ${version} ${uuid} ${img.path ?? "???"}`;
}

function formatTerminationCode(code: bigint, namespace: string | undefined): string {
  if (namespace === "SIGNAL" || (code >= 0n && code < 0x10000n)) return code.toString();
  return hex(code);
}

function formatCrash(header: JsonObject, body: JsonObject): string {
  const out: string[] = [];
  const images = readImages(body);
  const bundle = getObj(body, "bundleInfo");
  const osVersion = getObj(body, "osVersion");
  const exception = getObj(body, "exception");
  const termination = getObj(body, "termination");
  const threads = objects(getArr(body, "threads"));

  // --- Header section
  const procName = getStr(body, "procName") ?? getStr(header, "name") ?? getStr(header, "app_name");
  const short = getStr(bundle, "CFBundleShortVersionString") ?? getStr(header, "app_version");
  const build = getStr(bundle, "CFBundleVersion") ?? getStr(header, "build_version");
  let version: string | undefined;
  if (short && build) version = `${short} (${build})`;
  else version = short || build || undefined;

  const cpuType = getStr(body, "cpuType");
  const translated = getBool(body, "translated");
  const codeType =
    cpuType === undefined ? undefined : `${cpuType} (${translated === true ? "Translated" : "Native"})`;

  let osLine: string | undefined;
  const train = getStr(osVersion, "train");
  const osBuild = getStr(osVersion, "build");
  if (train !== undefined) osLine = osBuild !== undefined ? `${train} (${osBuild})` : train;
  else osLine = getStr(header, "os_version");

  pushFields(out, [
    ["Process", withPid(procName, getBig(body, "pid"))],
    ["Path", getStr(body, "procPath")],
    ["Identifier", getStr(bundle, "CFBundleIdentifier") ?? getStr(header, "bundleID") ?? procName],
    ["Version", version ?? "???"],
    ["Code Type", codeType],
    ["Role", getStr(body, "procRole")],
    ["Parent Process", withPid(getStr(body, "parentProc"), getBig(body, "parentPid"))],
    ["Coalition", withPid(getStr(body, "coalitionName"), getBig(body, "coalitionID"))],
    ["Responsible Process", withPid(getStr(body, "responsibleProc"), getBig(body, "responsiblePid"))],
    ["User ID", getText(body, "userID")],
  ]);
  out.push("");
  pushFields(out, [
    ["Date/Time", getStr(body, "captureTime") ?? getStr(header, "timestamp")],
    ["Launch Time", getStr(body, "procLaunch")],
    ["Hardware Model", getStr(body, "modelCode")],
    ["OS Version", osLine],
    ["Release Type", getStr(osVersion, "releaseType")],
  ]);
  out.push("");
  pushFields(out, [
    ["Crash Reporter Key", getStr(body, "crashReporterKey")],
    ["Incident Identifier", getStr(body, "incident") ?? getStr(header, "incident_id")],
    ["Sleep/Wake UUID", getStr(body, "sleepWakeUUID")],
  ]);
  const uptime = getText(body, "uptime");
  const wake = getText(body, "wakeTime");
  if (uptime !== undefined || wake !== undefined) {
    out.push("");
    pushFields(out, [
      ["Time Awake Since Boot", uptime !== undefined ? `${uptime} seconds` : undefined],
      ["Time Since Wake", wake !== undefined ? `${wake} seconds` : undefined],
    ]);
  }
  const sip = getStr(body, "sip");
  if (sip !== undefined) {
    out.push("");
    out.push(`System Integrity Protection: ${sip}`);
  }

  // --- Crashed thread / exception / termination
  let crashedIndex = threads.findIndex((t) => getBool(t, "triggered") === true);
  if (crashedIndex < 0) {
    const ft = getBig(body, "faultingThread");
    if (ft !== undefined && ft >= 0n && ft < BigInt(threads.length)) crashedIndex = Number(ft);
  }
  out.push("");
  if (crashedIndex >= 0) {
    const crashed = threads[crashedIndex];
    const queue =
      getStr(crashed, "queue") ?? getStr(getObj(getObj(body, "legacyInfo") ?? {}, "threadTriggered"), "queue");
    const parts = [String(crashedIndex)];
    const name = getStr(crashed, "name");
    if (name !== undefined) parts.push(name);
    if (queue !== undefined) parts.push(`Dispatch queue: ${queue}`);
    pushFields(out, [["Crashed Thread", parts.join("  ")]]);
    out.push("");
  }

  if (exception !== undefined) {
    const type = getStr(exception, "type");
    const signal = getStr(exception, "signal");
    pushFields(out, [
      ["Exception Type", type !== undefined ? (signal !== undefined ? `${type} (${signal})` : type) : signal],
      ["Exception Subtype", getStr(exception, "subtype")],
      ["Exception Message", getStr(exception, "message")],
      ["Exception Codes", getStr(exception, "codes")],
    ]);
  }

  if (termination !== undefined) {
    const ns = getStr(termination, "namespace");
    const code = getBig(termination, "code");
    const indicator = getStr(termination, "indicator");
    const reason: string[] = [];
    if (ns !== undefined) reason.push(`Namespace ${ns}`);
    if (code !== undefined) reason.push(`Code ${formatTerminationCode(code, ns)}`);
    let reasonLine = reason.join(", ");
    if (indicator !== undefined) reasonLine += (reasonLine ? " " : "") + indicator;
    if (exception !== undefined) out.push("");
    pushFields(out, [
      ["Termination Reason", reasonLine],
      ["Terminating Process", withPid(getStr(termination, "byProc"), getBig(termination, "byPid"))],
    ]);
    for (const r of getArr(termination, "reasons")) {
      if (typeof r === "string") out.push(r);
    }
    for (const d of getArr(termination, "details")) {
      if (typeof d === "string") out.push(d);
    }
  }

  const vmRegion = getStr(body, "vmRegionInfo");
  if (vmRegion !== undefined) {
    out.push("");
    out.push("VM Region Info: " + vmRegion);
  }

  const ktriage = getStr(body, "ktriageinfo");
  if (ktriage !== undefined) {
    out.push("");
    out.push("Kernel Triage:");
    out.push(ktriage.trimEnd());
  }

  const osFault = getObj(body, "os_fault");
  if (osFault !== undefined) {
    const faultParts: string[] = [];
    const subsystem = getStr(osFault, "subsystem");
    const category = getStr(osFault, "category");
    const format = getStr(osFault, "format");
    if (subsystem !== undefined) faultParts.push(`subsystem: ${subsystem}`);
    if (category !== undefined) faultParts.push(`category: ${category}`);
    if (faultParts.length > 0 || format !== undefined) {
      out.push("");
      out.push("OS Fault:");
      if (faultParts.length > 0) out.push(faultParts.join(", "));
      if (format !== undefined) out.push(format);
    }
  }

  const asi = getObj(body, "asi");
  if (asi !== undefined && Object.keys(asi).length > 0) {
    out.push("");
    out.push("Application Specific Information:");
    for (const key of Object.keys(asi)) {
      const v = asi[key];
      if (Array.isArray(v)) {
        for (const line of v) if (typeof line === "string") out.push(line);
      } else if (typeof v === "string") {
        out.push(v);
      }
    }
  }

  const asiBacktraces = getArr(body, "asiBacktraces").filter((v): v is string => typeof v === "string");
  asiBacktraces.forEach((bt, i) => {
    out.push("");
    out.push(`Application Specific Backtrace ${i}:`);
    out.push(bt.trimEnd());
  });

  // --- Backtraces
  const leb = getArr(body, "lastExceptionBacktrace");
  if (leb.length > 0) {
    out.push("");
    out.push("");
    out.push("Last Exception Backtrace:");
    out.push(...formatFrames(leb, images));
  }

  out.push("");
  // Threads with no frames are only noise ("Thread 12:" and nothing under it): leave them out, and say so.
  const empty: number[] = [];
  threads.forEach((thread, i) => {
    const crashed = i === crashedIndex;
    if (!crashed && objects(getArr(thread, "frames")).length === 0) {
      empty.push(i);
      return;
    }
    out.push("");
    const labelParts: string[] = [];
    const name = getStr(thread, "name");
    const queue = getStr(thread, "queue");
    if (name !== undefined) labelParts.push(name);
    if (queue !== undefined) labelParts.push(`Dispatch queue: ${queue}`);
    const title = `Thread ${i}${crashed ? " Crashed" : ""}:`;
    out.push(labelParts.length > 0 ? `${title}: ${labelParts.join(" ")}` : title);
    out.push(...formatFrames(getArr(thread, "frames"), images));
  });
  if (empty.length > 0) {
    out.push("");
    out.push(`(${empty.length} thread${empty.length === 1 ? "" : "s"} with no frames not shown: ${ranges(empty)})`);
  }

  if (crashedIndex >= 0) {
    const state = getObj(threads[crashedIndex], "threadState");
    if (state !== undefined) {
      const lines = formatThreadState(crashedIndex, state);
      if (lines.length > 0) {
        out.push("");
        out.push("");
        out.push(...lines);
      }
    }
  }

  // --- Binary images
  if (images.length > 0) {
    out.push("");
    out.push("");
    out.push("Binary Images:");
    // Real images by load address; placeholder entries (base 0, size 0) last.
    const isPlaceholder = (img: ImageInfo): boolean => img.base === 0n && img.size === 0n;
    const sorted = [...images].sort((a, b) => {
      if (isPlaceholder(a) !== isPlaceholder(b)) return isPlaceholder(a) ? 1 : -1;
      return a.base < b.base ? -1 : a.base > b.base ? 1 : 0;
    });
    for (const img of sorted) out.push(formatBinaryImage(img));
  }

  const vmSummary = getStr(body, "vmSummary");
  if (vmSummary !== undefined) {
    out.push("");
    out.push("");
    out.push(vmSummary.trimEnd());
  }

  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Jetsam / low-memory event (bug_type 298) summary
// ---------------------------------------------------------------------------

const TOP_PROCESSES = 15;
const MEMORY_PAGE_KINDS = [
  "free", "active", "inactive", "speculative", "wired", "purgeable",
  "throttled", "fileBacked", "anonymous",
];

function getNum(o: JsonObject | undefined, key: string): number | undefined {
  if (o === undefined) return undefined;
  const v = o[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "bigint") return Number(v);
  return undefined;
}

/** Pages as MB when the page size is known, otherwise as a page count. */
function pagesText(pages: number, pageSize: number | undefined): string {
  if (pageSize === undefined) return `${pages} pages`;
  return bytesText(pages * pageSize);
}

function bytesText(bytes: number): string {
  const mb = bytes / 1048576;
  return `${mb > 0 && mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

function jetsamProcess(p: JsonObject, pageSize: number | undefined, killed: boolean): string {
  const parts = [withPid(getStr(p, "name"), getBig(p, "pid")) ?? "???"];
  const reason = getStr(p, "reason");
  if (killed && reason !== undefined) parts.push(`killed: ${reason}`);
  const rpages = getNum(p, "rpages");
  if (rpages !== undefined) parts.push(`resident ${pagesText(rpages, pageSize)}`);
  const max = getNum(p, "lifetimeMax");
  if (max !== undefined) parts.push(`lifetime max ${pagesText(max, pageSize)}`);
  const purgeable = getNum(p, "purgeable");
  if (killed && purgeable !== undefined && purgeable > 0) parts.push(`purgeable ${pagesText(purgeable, pageSize)}`);
  const priority = getText(p, "priority");
  if (killed && priority !== undefined) parts.push(`priority ${priority}`);
  const coalition = getText(p, "coalition");
  if (killed && coalition !== undefined) parts.push(`coalition ${coalition}`);
  const states = getArr(p, "states").filter((s): s is string => typeof s === "string");
  if (states.length > 0) parts.push(`states: ${states.join(",")}`);
  return "  " + parts.join("  ");
}

function formatJetsam(header: JsonObject, body: JsonObject): string {
  const out: string[] = ["Jetsam Event (low memory)", ""];
  const memory = getObj(body, "memoryStatus");
  const pageSize = getNum(memory, "pageSize") ?? getNum(body, "pageSize");
  const uptime = getText(body, "uptime");
  pushFields(out, [
    ["Date/Time", getStr(body, "date") ?? getStr(header, "timestamp")],
    ["OS Version", getStr(body, "build") ?? getStr(header, "os_version")],
    ["Hardware Model", getStr(body, "product")],
    ["Incident Identifier", getStr(body, "incident") ?? getStr(header, "incident_id")],
    ["Time Awake Since Boot", uptime !== undefined ? `${uptime} seconds` : undefined],
    ["Page Size", pageSize !== undefined ? `${pageSize} bytes` : undefined],
    ["Largest Process", getStr(body, "largestProcess")],
  ]);

  const pages = memory !== undefined ? getObj(memory, "memoryPages") : undefined;
  const memParts: string[] = [];
  for (const kind of MEMORY_PAGE_KINDS) {
    const n = getNum(pages, kind);
    if (n !== undefined) memParts.push(`${kind} ${pagesText(n, pageSize)}`);
  }
  const compressor = getNum(memory, "compressorSize");
  const uncompressed = getNum(memory, "uncompressed");
  if (compressor !== undefined) {
    const holding = uncompressed !== undefined ? ` (holding ${pagesText(uncompressed, pageSize)} uncompressed)` : "";
    memParts.push(`compressor ${pagesText(compressor, pageSize)}${holding}`);
  }
  const zone = getStr(memory, "largestZone");
  const zoneSize = getNum(memory, "largestZoneSize");
  if (zone !== undefined) memParts.push(`largest zone ${zone}${zoneSize !== undefined ? ` ${bytesText(zoneSize)}` : ""}`);
  if (memParts.length > 0) {
    out.push("");
    out.push("Memory Status:");
    out.push("  " + memParts.join(", "));
  }

  const processes = objects(getArr(body, "processes"));
  const killed = processes.filter((p) => getStr(p, "reason") !== undefined);
  out.push("");
  if (killed.length > 0) {
    out.push(`Killed Processes (${killed.length}):`);
    for (const p of killed) out.push(jetsamProcess(p, pageSize, true));
  } else {
    out.push("Killed Processes: none recorded");
  }

  const top = [...processes]
    .sort((a, b) => (getNum(b, "rpages") ?? 0) - (getNum(a, "rpages") ?? 0))
    .slice(0, TOP_PROCESSES);
  if (top.length > 0) {
    out.push("");
    out.push(`Top ${top.length} Processes by Resident Memory:`);
    for (const p of top) out.push(jetsamProcess(p, pageSize, false));
  }

  out.push("");
  out.push(`${processes.length} processes in this report; format 'raw' gives every process and field.`);
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function headerSummary(header: JsonObject): string[] {
  const out: string[] = [];
  pushFields(out, [
    ["Name", getStr(header, "name") ?? getStr(header, "app_name")],
    ["Bug Type", getText(header, "bug_type")],
    ["Timestamp", getStr(header, "timestamp")],
    ["OS Version", getStr(header, "os_version")],
    ["Bundle ID", getStr(header, "bundleID")],
    ["App Version", getStr(header, "app_version")],
    ["Build Version", getStr(header, "build_version")],
    ["Incident Identifier", getStr(header, "incident_id")],
  ]);
  return out;
}

function looksLikeIpsHeader(v: unknown): v is JsonObject {
  return isObject(v) && ("bug_type" in v || "incident_id" in v);
}

export function formatIps(raw: string): FormattedReport {
  try {
    return formatIpsUnsafe(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { text: raw, format: "raw", note: `Could not format report (${message}); returned unchanged.` };
  }
}

function formatIpsUnsafe(raw: string): FormattedReport {
  const text = raw.replace(/^﻿/, "");
  const nl = text.indexOf("\n");
  const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim();
  const rest = nl >= 0 ? text.slice(nl + 1) : "";

  const headerParsed = firstLine.startsWith("{") ? parseJson(firstLine) : undefined;
  if (headerParsed === undefined || !headerParsed.ok || !looksLikeIpsHeader(headerParsed.value)) {
    return {
      text: raw,
      format: "raw",
      note: "Not a JSON .ips report (no JSON header line); returned unchanged.",
    };
  }
  const header = headerParsed.value;
  const bugType = getText(header, "bug_type");
  const typeLabel = bugType ?? "unknown";
  const restTrimmed = rest.trim();

  if (restTrimmed === "") {
    return {
      text: prettyJson(header) + "\n",
      format: "raw",
      bugType,
      note: `Report (bug_type ${typeLabel}) has a header but no body.`,
    };
  }

  const firstChar = restTrimmed[0];
  if (firstChar === "{" || firstChar === "[") {
    const bodyParsed = parseJson(restTrimmed);
    if (bodyParsed.ok) {
      const body = bodyParsed.value;
      const hasCrashShape =
        isObject(body) && Array.isArray(body["threads"]) && Array.isArray(body["usedImages"]);
      if (isObject(body) && bugType === "298" && Array.isArray(body["processes"])) {
        try {
          return { text: formatJetsam(header, body), format: "readable", bugType };
        } catch {
          // Unexpected shape: fall through to the pretty-printed JSON below.
        }
      }
      if (isObject(body) && (bugType === "309" || hasCrashShape)) {
        try {
          return { text: formatCrash(header, body), format: "readable", bugType };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            text: prettyJson(header) + "\n" + prettyJson(body) + "\n",
            format: "raw",
            bugType,
            note: `Readable crash layout failed (${message}); showing pretty-printed JSON instead.`,
          };
        }
      }
      return {
        text: prettyJson(header) + "\n" + prettyJson(body) + "\n",
        format: "raw",
        bugType,
        note: `No readable layout exists for bug_type ${typeLabel}; showing pretty-printed JSON header and body.`,
      };
    }
    // JSON-looking body that does not parse as one document (truncated or JSON lines).
    return {
      text: [...headerSummary(header), "", rest].join("\n"),
      format: "raw",
      bugType,
      note: `Body of bug_type ${typeLabel} report is not a single valid JSON document (possibly JSON lines or truncated); returned as-is.`,
    };
  }

  // Plain-text body: already human readable.
  return {
    text: [...headerSummary(header), "", rest].join("\n"),
    format: "readable",
    bugType,
  };
}
