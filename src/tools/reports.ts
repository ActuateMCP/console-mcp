/** Crash and diagnostic reports on this Mac. */
import os from "node:os";
import path from "node:path";
import { REPORT_DIRS } from "../core/config.js";
import { localStamp } from "../core/time.js";
import { track } from "../core/children.js";
import { execFile } from "node:child_process";
import { fail, ok, text } from "../core/respond.js";
import { formatIps } from "../core/ips.js";
import { DEVICE_REPORT_KINDS, type DeviceReportKind, deviceReportKind } from "../core/devicectl.js";
import { type SymbolicationResult, symbolicateIps } from "../core/symbolicate.js";
import { promises as fs } from "node:fs";
import { resolveLogFile } from "./files.js";
import { server } from "../server.js";
import { z } from "zod";

// ---------- crash & diagnostic reports ----------

/** A name or path parameter: "" is refused with a clear message instead of meaning "nothing". */
export const nonEmpty = (what: string) => z.string().min(1, `${what} must not be empty`);

/** The time stamp in report names: Foo-2026-01-15-100005.ips, Foo_2026-01-15-100005_Host.diag. */
const STAMP = /[-_]\d{4}-\d{2}-\d{2}-\d{6}(?:\.\d+)?(?=[-_.]|$)/;

/** What a report on this Mac probably is, from its name. Mac names differ from the device's in a few ways. */
export function macReportKind(name: string): DeviceReportKind {
  if (/\.core_analytics$/i.test(name) || /^(Analytics|SFA-|proactive_event_tracker)/i.test(name)) return "analytics";
  if (/\.(hang|shutdownStall)$/i.test(name)) return "hang";
  if (/\.panic$/i.test(name)) return "crash";
  if (/_resource\.diag$/i.test(name)) return "resource";
  // Proc_<stamp>_<host>.diag: microstackshot reports (disk writes, CPU, wakeups) — DiagnosticRequest_* aside.
  if (!/^DiagnosticRequest/i.test(name) && /._\d{4}-\d{2}-\d{2}-\d{6}_.+\.diag$/i.test(name)) return "resource";
  return deviceReportKind(name);
}

/** Names that come before the time stamp but aren't a process. */
const NOT_A_PROCESS = /^(JetsamEvent|Stackshot|stacks|panic-full|panic-base|disk writes|DiagnosticRequest.*)$/i;

/** The process a report is about, from its name (the part before the time stamp), when there is one. */
export function reportProcess(name: string, kind: DeviceReportKind): string | undefined {
  if (kind === "analytics" || kind === "jetsam") return undefined;
  const at = name.search(STAMP);
  if (at <= 0) return undefined;
  const p = name
    .slice(0, at)
    .replace(/^ExcUserFault_/i, "")
    .replace(/^stacks\+/i, "")
    .replace(/\.\w+_resource$/i, "");
  return p === "" || NOT_A_PROCESS.test(p) ? undefined : p;
}

export async function listReports() {
  const found: { name: string; dir: string; size: number; mtime: Date }[] = [];
  for (const dir of REPORT_DIRS) {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue; // missing or no permission
    }
    for (const name of names) {
      try {
        // lstat: a symlink in a report folder could point anywhere, so it isn't a report.
        const st = await fs.lstat(path.join(dir, name));
        if (st.isFile()) found.push({ name, dir, size: st.size, mtime: st.mtime });
      } catch {}
    }
  }
  // Sort on the instant, not the text: the offset in local times can change (daylight saving).
  return found
    .sort((x, y) => y.mtime.getTime() - x.mtime.getTime())
    .map(({ name, dir, size, mtime }) => {
      const kind = macReportKind(name);
      // An undefined process is left out of the JSON.
      return { name, dir, kind, process: reportProcess(name, kind), size, modified: localStamp(mtime) };
    });
}

/** UDID of the simulator a report's process ran in, from its coalition or path near the top of the file. */
const SIM_UDID = "([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})";
const SIM_IN_HEAD = [
  new RegExp(String.raw`"coalitionName"\s*:\s*"com\.apple\.CoreSimulator\.SimDevice\.${SIM_UDID}"`),
  new RegExp(String.raw`"procPath"\s*:\s*"[^"\n]*?\\?/CoreSimulator\\?/Devices\\?/${SIM_UDID}\\?/`),
  new RegExp(String.raw`^(?:Resource )?Coalition:\s+"?com\.apple\.CoreSimulator\.SimDevice\.${SIM_UDID}`, "m"),
  new RegExp(String.raw`^Path:\s+[^\n]*?/CoreSimulator/Devices/${SIM_UDID}/`, "m"),
];
/** Those fields are in the first 3 KB of real reports; reading 8 KB of each listed file costs a few ms. */
const HEAD_BYTES = 8192;

export async function reportSimulator(file: string): Promise<string | undefined> {
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(file, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    const head = buf.toString("utf8", 0, bytesRead);
    for (const re of SIM_IN_HEAD) {
      const m = re.exec(head);
      if (m) return m[1].toUpperCase();
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

server.registerTool(
  "list_crash_reports",
  {
    title: "List crash & diagnostic reports",
    description:
      "Lists the DiagnosticReports folders (Console.app's 'Crash Reports' sections), newest first, " +
      "each with a `kind` guessed from its file name, the `process` when the name gives one, and `simulator` (UDID) for a simulator's process. " +
      "`by_kind` counts the matches of every kind, before the `kind` filter.",
    inputSchema: {
      name_contains: z.string().optional().describe("Filter by filename, e.g. the app name"),
      process: z.string().optional().describe("Only this process (case-insensitive exact match)"),
      kind: z.enum(DEVICE_REPORT_KINDS).optional().describe("Only this kind, e.g. 'crash'"),
      limit: z.number().int().min(1).max(500).default(50),
    },
  },
  async (a) => {
    try {
      let r = await listReports();
      if (a.name_contains) {
        const n = a.name_contains.toLowerCase();
        r = r.filter((x) => x.name.toLowerCase().includes(n));
      }
      if (a.process) {
        const p = a.process.toLowerCase();
        r = r.filter((x) => x.process?.toLowerCase() === p);
      }
      const byKind: Partial<Record<DeviceReportKind, number>> = {};
      for (const x of r) byKind[x.kind] = (byKind[x.kind] ?? 0) + 1;
      if (a.kind) r = r.filter((x) => x.kind === a.kind);
      const page = await Promise.all(
        r.slice(0, a.limit).map(async (x) => {
          const simulator = await reportSimulator(path.join(x.dir, x.name));
          // An undefined simulator is left out of the JSON.
          return { name: x.name, dir: x.dir, kind: x.kind, process: x.process, simulator, size: x.size, modified: x.modified };
        }),
      );
      return ok({ searched: REPORT_DIRS, by_kind: byKind, total: r.length, returned: page.length, reports: page });
    } catch (e) {
      return fail(e);
    }
  },
);

export const formatShape = {
  format: z
    .enum(["readable", "raw"])
    .default("readable")
    .describe("'readable' turns .ips JSON crash reports into the text layout Console.app shows; 'raw' returns the file as-is"),
  offset: z.number().int().min(0).default(0),
  max_chars: z.number().int().min(1000).max(200_000).default(40_000),
  symbolicate: z
    .boolean()
    .default(true)
    .describe(
      "Fill in missing function names and file:line from dSYMs matched by UUID (Spotlight and dsym_paths). Readable format only.",
    ),
  dsym_paths: z
    .array(nonEmpty("a dsym_paths entry"))
    .optional()
    .describe(
      "Extra places to find dSYMs: .dSYM or .xcarchive bundles, or folders to search (e.g. DerivedData Build/Products)",
    ),
};

export async function pageReport(
  title: string,
  body: string,
  format: "readable" | "raw",
  offset: number,
  maxChars: number,
  sym: { symbolicate: boolean; dsym_paths?: string[] } = { symbolicate: false },
) {
  let shown = body;
  let note: string | undefined;
  let used: "readable" | "raw" = "raw";
  let symNote: string | undefined;
  if (format === "readable") {
    let source = body;
    if (sym.symbolicate) {
      const s = await symbolicateIps(body, { dsymPaths: sym.dsym_paths, spotlight: true });
      source = s.text;
      const d = describeSymbolication(s);
      symNote = d !== undefined ? `symbolication: ${d}` : undefined;
    }
    const f = formatIps(source);
    shown = f.text;
    used = f.format;
    note = f.note;
  }
  if (offset > 0 && offset >= shown.length) {
    throw new Error(`offset ${offset} is past the end: the ${used} report is ${shown.length} chars (last page: offset ${Math.max(0, shown.length - maxChars)})`);
  }
  const chunk = shown.slice(offset, offset + maxChars);
  const next = offset + chunk.length < shown.length ? offset + chunk.length : null;
  return text(
    `# ${title} (${used}, ${shown.length} chars, showing ${offset}–${offset + chunk.length}${next !== null ? `, next offset ${next}` : ""})` +
      `${note ? `\n# note: ${note}` : ""}${symNote ? `\n# ${symNote}` : ""}\n\n${chunk}`,
  );
}

/** What symbolication did and why frames still lack names or file:line, in one line; undefined for reports it doesn't apply to. */
export function describeSymbolication(s: SymbolicationResult): string | undefined {
  if (!s.crash) return undefined;
  const done = s.images.filter((i) => i.status === "symbolicated");
  const mismatched = s.images.filter((i) => (i.status === "no_dsym" || i.missing_lines) && i.mismatch?.length);
  const missing = s.images.filter((i) => i.status === "no_dsym" && !i.mismatch?.length && !i.system);
  const apple = s.images.filter((i) => i.status === "no_dsym" && !i.mismatch?.length && i.system);
  const noLines = s.images.filter((i) => i.missing_lines && !i.mismatch?.length);
  const failed = s.images.filter((i) => i.status === "failed");
  const parts: string[] = [];
  if (done.length) parts.push(`symbolicated ${done.map((i) => `${i.name} (${i.frames} frames, ${i.dsym})`).join(", ")}`);
  for (const i of mismatched) parts.push(`UUID mismatch for ${i.name}: the report's is ${i.uuid}, but dsym_paths has ${(i.mismatch ?? []).join(", ")} (another build)`);
  if (missing.length) {
    const list = missing.slice(0, 5).map((i) => `${i.name} <${i.uuid}>`).join(", ");
    parts.push(
      `no dSYM found for ${list}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}` +
        `${missing[0].error ? ` (${missing[0].error})` : ""}; for your own app, pass dsym_paths with the matching build's .dSYM/.xcarchive/folder`,
    );
  }
  if (apple.length) {
    const list = apple.slice(0, 5).map((i) => i.name).join(", ");
    parts.push(`${list}${apple.length > 5 ? ` and ${apple.length - 5} more` : ""}: Apple's code with no symbols in the report (no dSYM to find)`);
  }
  if (noLines.length) {
    const list = noLines.map((i) => `${i.name} <${i.uuid}> (${i.missing_lines} frames)`).join(", ");
    parts.push(`${list}: function names but no file:line; dsym_paths with the matching .dSYM would add them`);
  }
  if (failed.length) parts.push(`symbolication failed for ${failed.map((i) => `${i.name}: ${i.error ?? "unknown error"}`).join("; ")}`);
  const cited = new Set(mismatched.flatMap((i) => i.mismatch ?? []));
  const u = (s.unmatched_dsyms ?? []).filter((d) => !cited.has(d));
  if (u.length) {
    parts.push(`no image in this report matches the dSYMs in dsym_paths (${u.slice(0, 3).join(", ")}${u.length > 3 ? ` and ${u.length - 3} more` : ""})`);
  }
  return parts.length ? parts.join("; ") : "not needed (every frame has a function name)";
}

export async function findReport(name: string) {
  // Only allow files that actually live in a report dir — no path traversal.
  const all = await listReports();
  const match = all.find((r) => r.name === name);
  if (!match || name !== path.basename(name)) throw new Error(`No report named ${name}${suggestReports(name, all)}`);
  return match;
}

/** " Did you mean ...?" for a name that isn't listed: same name in another case or without its folder, else names containing it or for the same process. */
function suggestReports(name: string, all: { name: string; kind: DeviceReportKind; process?: string }[]): string {
  const base = path.basename(name.trim());
  const lower = base.toLowerCase();
  if (lower === "") return "";
  let close = all.filter((r) => r.name.toLowerCase() === lower);
  if (close.length === 0) close = all.filter((r) => r.name.toLowerCase().includes(lower) || (lower.length >= 8 && lower.includes(r.name.toLowerCase())));
  if (close.length === 0) {
    const proc = reportProcess(base, macReportKind(base))?.toLowerCase() ?? lower.replace(/\.[^.]*$/, "");
    close = all.filter((r) => r.process?.toLowerCase() === proc);
  }
  const names = [...new Set(close.map((r) => r.name))];
  if (names.length === 0) return ". list_crash_reports gives the exact names.";
  const shown = names.slice(0, 5).join(", ");
  return `. Did you mean ${shown}${names.length > 5 ? ` (${names.length - 5} more)` : ""}? Names are case-sensitive and have no folder.`;
}

server.registerTool(
  "read_crash_report",
  {
    title: "Read a crash report",
    description:
      "Read one report by the exact `name` returned from list_crash_reports. .ips crash reports are shown in Console's readable layout " +
      "(exception, crashed thread, backtraces, binary images) unless format is 'raw'. Long reports are paged with offset.",
    inputSchema: { name: nonEmpty("name"), ...formatShape },
  },
  async (a) => {
    try {
      const match = await findReport(a.name);
      const body = await fs.readFile(path.join(match.dir, match.name), "utf8");
      return await pageReport(match.name, body, a.format, a.offset, a.max_chars, a);
    } catch (e) {
      return fail(e);
    }
  },
);

/** Move a file to the user's Trash, like Finder/Console "Move to Trash" (it can be put back). */
export async function moveToTrash(file: string): Promise<string> {
  const trash = path.join(os.homedir(), ".Trash");
  const ext = path.extname(file);
  const base = path.basename(file, ext);
  let dest = path.join(trash, path.basename(file));
  // lstat, not access: access follows symlinks, so a dangling symlink in the Trash would look free and be overwritten.
  for (let i = 2; ; i++) {
    try {
      await fs.lstat(dest);
      dest = path.join(trash, `${base} ${i}${ext}`);
    } catch {
      break;
    }
  }
  try {
    await fs.rename(file, dest);
  } catch (e) {
    const code = e instanceof Error && "code" in e ? String(e.code) : "";
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(`No permission to move ${file} (files in /Library or /var/log usually need root)`);
    }
    throw e;
  }
  return dest;
}

server.registerTool(
  "trash_crash_report",
  {
    title: "Move a crash report to the Trash",
    description:
      "Move a report (by exact name from list_crash_reports) to the user's Trash, like Console's Move to Trash. It can be restored from the Trash. " +
      "Only do this when the user asked for it.",
    inputSchema: { name: nonEmpty("name") },
  },
  async (a) => {
    try {
      const match = await findReport(a.name);
      const dest = await moveToTrash(path.join(match.dir, match.name));
      return ok({ moved: path.join(match.dir, match.name), to: dest });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "reveal_in_finder",
  {
    title: "Reveal in Finder",
    description:
      "Show a crash report (by name) or log file (by path from list_log_files) selected in a Finder window, like Console's Reveal in Finder. " +
      "Use it to point the user at a file.",
    inputSchema: {
      crash_report: nonEmpty("crash_report").optional().describe("Exact name from list_crash_reports"),
      log_file: nonEmpty("log_file").optional().describe("Absolute path from list_log_files"),
    },
  },
  async (a) => {
    try {
      if ((a.crash_report === undefined) === (a.log_file === undefined)) throw new Error("Give exactly one of crash_report or log_file");
      let file: string;
      if (a.crash_report !== undefined) {
        const m = await findReport(a.crash_report);
        file = path.join(m.dir, m.name);
      } else file = (await resolveLogFile(a.log_file ?? "")).real;
      await new Promise<void>((resolve, reject) =>
        track(execFile("/usr/bin/open", ["-R", file], (err, _o, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve()))),
      );
      return ok({ revealed: file });
    } catch (e) {
      return fail(e);
    }
  },
);
