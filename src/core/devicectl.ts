/**
 * Connected devices (iPhone, iPad, Watch via its iPhone) and simulators,
 * through Apple's own `xcrun devicectl` and `xcrun simctl`.
 */
import { execFile } from "node:child_process";
import { promises as fs, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { track } from "./children.js";
import { localStamp } from "./time.js";

const XCRUN = process.env.CONSOLE_MCP_XCRUN ?? "/usr/bin/xcrun";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown): Json => (isObj(v) ? v : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

function run(args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    track(
      execFile(XCRUN, args, { maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
        if (err && typeof err.code !== "number") return reject(new Error(`xcrun ${args.slice(0, 3).join(" ")} failed: ${err.message}`));
        resolve({ stdout, stderr, code: err && typeof err.code === "number" ? err.code : 0 });
      }),
    );
  });
}

/** Run a devicectl command with --json-output to a temp file and return its `result`. */
async function devicectl(args: string[], timeoutMs = 60_000): Promise<Json> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "console-mcp-"));
  const out = path.join(dir, "out.json");
  try {
    const r = await run(["devicectl", ...args, "--json-output", out, "--timeout", String(Math.ceil(timeoutMs / 1000))], timeoutMs + 5000);
    let doc: Json;
    try {
      doc = obj(JSON.parse(await fs.readFile(out, "utf8")));
    } catch {
      throw new Error(`devicectl ${args.slice(0, 3).join(" ")} failed: ${r.stderr.trim() || `exit code ${r.code}`}`);
    }
    if (str(obj(doc.info).outcome) !== "success") {
      const ui = obj(obj(doc.error).userInfo);
      const msg = str(obj(ui.NSLocalizedDescription).string) ?? str(ui.NSLocalizedDescription) ?? r.stderr.trim();
      const reason = str(obj(ui.NSLocalizedFailureReason).string);
      throw new Error(`devicectl: ${msg || "failed"}${reason ? ` (${reason})` : ""}`);
    }
    return obj(doc.result);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export interface DeviceInfo {
  name?: string;
  udid?: string;
  kind: "physical" | "simulator";
  platform?: string;
  model?: string;
  os_version?: string;
  state: string;
  transport?: string;
  paired?: boolean;
}

interface SimInfo {
  udid: string;
  name: string;
  state: string;
  runtime: string;
  available: boolean;
}

export async function listSimulators(): Promise<SimInfo[]> {
  const r = await run(["simctl", "list", "devices", "--json"], 30_000);
  if (r.code !== 0) throw new Error(`simctl list failed: ${r.stderr.trim()}`);
  const out: SimInfo[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    throw new Error("simctl list returned invalid JSON");
  }
  for (const [runtime, devs] of Object.entries(obj(obj(parsed).devices))) {
    for (const d of arr(devs)) {
      const o = obj(d);
      const udid = str(o.udid);
      if (!udid) continue;
      out.push({
        udid,
        name: str(o.name) ?? "",
        state: str(o.state) ?? "unknown",
        runtime: runtime.replace("com.apple.CoreSimulator.SimRuntime.", ""),
        available: bool(o.isAvailable) ?? false,
      });
    }
  }
  return out;
}

/** A simulator as list_devices shows it: only available ones are listed, with the runtime as "iOS 27.2". */
export type SimRow = Omit<SimInfo, "available">;

export async function listDevices(): Promise<{ physical: DeviceInfo[]; simulators: SimRow[]; errors: string[] }> {
  const errors: string[] = [];
  const physical: DeviceInfo[] = [];
  try {
    const res = await devicectl(["list", "devices"], 30_000);
    for (const d of arr(res.devices)) {
      const o = obj(d);
      const hp = obj(o.hardwareProperties);
      if (str(hp.reality) === "simulated") continue; // simctl reports simulators with their real state
      const dp = obj(o.deviceProperties);
      const cp = obj(o.connectionProperties);
      physical.push({
        name: str(dp.name),
        udid: str(hp.udid),
        kind: "physical",
        platform: str(hp.platform),
        model: str(hp.productType),
        os_version: str(dp.osVersionNumber),
        state: str(cp.tunnelState) ?? "unknown",
        transport: str(cp.transportType),
        paired: str(cp.pairingState) === "paired",
      });
    }
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }
  let simulators: SimRow[] = [];
  try {
    simulators = (await listSimulators())
      .filter((s) => s.available)
      .map((s) => ({ udid: s.udid, name: s.name, state: s.state, runtime: runtimeLabel(s.runtime) }));
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }
  return { physical, simulators, errors };
}

/** Device names often hold curly apostrophes and non-breaking spaces; compare without those differences. */
export function sameName(a: string, b: string): boolean {
  const n = (s: string) => s.normalize("NFC").replace(/[\u00a0\u2007\u202f]/g, " ").replace(/[\u2018\u2019\u02bc]/g, "'").trim().toLowerCase();
  return n(a) === n(b);
}

/** UDIDs are hex; compare them without regard to case. */
const sameUdid = (a: string | undefined, b: string) => a !== undefined && a.toUpperCase() === b.toUpperCase();

/** Find a paired physical device by name or UDID. */
export async function resolvePhysicalDevice(device: string): Promise<DeviceInfo & { udid: string }> {
  if (device.trim() === "") throw new Error("device must not be empty: give a name or UDID from list_devices");
  const { physical, errors } = await listDevices();
  const named = physical.filter((d) => d.name !== undefined && sameName(d.name, device));
  if (!physical.some((d) => sameUdid(d.udid, device)) && named.length > 1) {
    const list = named.map((d) => `${d.udid} (${d.platform ?? "?"}, ${d.state})`).join(", ");
    throw new Error(`Several devices are named ${device}; use the UDID: ${list}`);
  }
  const match = physical.find((d) => sameUdid(d.udid, device)) ?? named[0];
  if (!match?.udid) {
    const known = physical.map((d) => `${d.name} (${d.udid})`).join(", ") || "none";
    throw new Error(`No device named ${device}. Devices: ${known}${errors.length ? `. ${errors.join("; ")}` : ""}`);
  }
  return { ...match, udid: match.udid };
}

/** "iOS-27-2" -> "iOS 27.2"; "iOS-27-2-iPhone19-4" -> "iOS 27.2 (iPhone19-4)". */
const runtimeLabel = (r: string) => r.replace(/^([A-Za-z]+)-(\d+)-(\d+)(?:-(.+))?$/, (_m, os: string, maj: string, min: string, rest?: string) => `${os} ${maj}.${min}${rest ? ` (${rest})` : ""}`);

/** Version parts of a runtime ("iOS-27-2" -> [27, 2]), for sorting newest first. */
const runtimeVersion = (r: string): number[] => (/^[A-Za-z]+-(\d+)-(\d+)/.exec(r) ?? []).slice(1).map(Number);

const SIM_LIST_MAX = 10;

/** Available simulators for an error message, most useful first: booted, iOS, newest runtime, iPhones; at most SIM_LIST_MAX. */
export function describeSimulators(sims: SimInfo[]): string {
  const avail = sims.filter((s) => s.available);
  if (avail.length === 0) return "No simulators are installed (Xcode > Settings > Components adds runtimes).";
  const rank = (s: SimInfo) => [
    s.state === "Booted" ? 0 : 1,
    s.runtime.startsWith("iOS-") ? 0 : 1,
    ...runtimeVersion(s.runtime).map((v) => -v),
    /iPhone/.test(s.name) ? 0 : /iPad/.test(s.name) ? 1 : 2,
  ];
  const sorted = [...avail].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < Math.max(ra.length, rb.length); i++) {
      const d = (ra[i] ?? 0) - (rb[i] ?? 0);
      if (d !== 0) return d;
    }
    return a.name.localeCompare(b.name);
  });
  const shown = sorted.slice(0, SIM_LIST_MAX).map((s) => `${s.name} (${s.udid}, ${runtimeLabel(s.runtime)}, ${s.state})`);
  const more = sorted.length > SIM_LIST_MAX ? ` and ${sorted.length - SIM_LIST_MAX} more (list_devices with booted_simulators_only: false)` : "";
  return `Simulators: ${shown.join("; ")}${more}.`;
}

const BOOT_HINT = "Boot one with `xcrun simctl boot <UDID>` or by opening Simulator.app, then retry.";

/** Resolve a simulator name or UDID (or "booted") to a booted simulator's UDID. */
export async function resolveBootedSimulator(sim: string): Promise<string> {
  if (sim.trim() === "") throw new Error("simulator must not be empty: give a name, UDID or 'booted' (see list_devices)");
  const sims = await listSimulators();
  const booted = sims.filter((s) => s.state === "Booted");
  if (sim === "booted") {
    if (booted.length === 1) return booted[0].udid;
    if (booted.length === 0) throw new Error(`No simulator is booted. ${BOOT_HINT} ${describeSimulators(sims)}`);
    throw new Error(`Several simulators are booted; name one: ${booted.map((s) => `${s.name} (${s.udid})`).join(", ")}`);
  }
  const byUdid = sims.filter((s) => sameUdid(s.udid, sim));
  const matches = byUdid.length ? byUdid : sims.filter((s) => sameName(s.name, sim));
  if (matches.length === 0) throw new Error(`No simulator named ${sim}. ${describeSimulators(sims)}`);
  const live = matches.filter((s) => s.state === "Booted");
  const list = (l: SimInfo[]) => l.map((s) => `${s.udid} (${runtimeLabel(s.runtime)}, ${s.state})`).join(", ");
  if (live.length === 0) {
    const avail = matches.filter((s) => s.available);
    if (avail.length > 1) {
      throw new Error(`Several simulators are named ${sim} and none is booted; boot the one you mean and use its UDID: ${list(avail)}`);
    }
    const m = avail[0] ?? matches[0];
    throw new Error(`Simulator ${sim} is not booted (state: ${m.state}). Boot it with \`xcrun simctl boot ${m.udid}\` or by opening Simulator.app, then retry.`);
  }
  if (live.length > 1) throw new Error(`Several booted simulators are named ${sim}; use the UDID: ${list(live)}`);
  return live[0].udid;
}

/** Command and leading args that run `log` inside a booted simulator. */
export function simulatorLogCommand(udid: string): { bin: string; prefix: string[] } {
  return { bin: XCRUN, prefix: ["simctl", "spawn", udid, "log"] };
}

/** What a file in the device's crash-log folder probably is, judged from its name alone. */
export const DEVICE_REPORT_KINDS = ["crash", "jetsam", "resource", "user_fault", "hang", "trace", "diagnostic", "analytics", "metadata"] as const;
export type DeviceReportKind = (typeof DEVICE_REPORT_KINDS)[number];

/** Report names from analytics/telemetry, not from a misbehaving process. */
const ANALYTICS_RE = /^(Analytics|SiriSearchFeedback|xp_amp_|proactive_event_tracker|SFA-|log-power|WiFi|AMT|aggregated|powerlog)/i;

export function deviceReportKind(relPath: string): DeviceReportKind {
  const name = relPath.slice(relPath.lastIndexOf("/") + 1);
  if (/\.(synced|session)$/i.test(name)) return "analytics";
  // A .tailspin is a binary trace (for Instruments or spindump), not a readable report.
  if (/\.tailspin$/i.test(name)) return "trace";
  if (/\.spin$/i.test(name) || /^stacks[-+]/i.test(name)) return "hang";
  if (!/\.(ips|crash|diag)$/i.test(name)) return "metadata";
  if (/^JetsamEvent/i.test(name)) return "jetsam";
  if (/_resource-/i.test(name)) return "resource";
  if (/^ExcUserFault/i.test(name)) return "user_fault";
  if (/^DiagnosticRequest/i.test(name) || /\.diag$/i.test(name)) return "diagnostic";
  if (ANALYTICS_RE.test(name)) return "analytics";
  return "crash";
}

export interface DeviceCrashLog {
  path: string;
  kind: DeviceReportKind;
  size?: number;
  modified?: string;
}

/** A device whose crash reports can be listed: a Watch's are on its iPhone. */
async function resolveReportDevice(device: string): Promise<DeviceInfo & { udid: string }> {
  const d = await resolvePhysicalDevice(device);
  if (d.platform === "watchOS") {
    throw new Error(
      `${d.name ?? device} is an Apple Watch. Its crash reports are synced to the paired iPhone: use the iPhone as \`device\` (ProxiedDevice-*/ paths).`,
    );
  }
  return d;
}

export async function listDeviceCrashLogs(device: string): Promise<DeviceCrashLog[]> {
  const { udid } = await resolveReportDevice(device);
  const res = await devicectl(["device", "info", "files", "--device", udid, "--domain-type", "systemCrashLogs"], 120_000);
  const out: { log: DeviceCrashLog; ms: number }[] = [];
  for (const f of arr(res.files)) {
    const o = obj(f);
    if (bool(obj(o.resources).isDirectory)) continue;
    const p = str(o.relativePath) ?? str(o.name);
    if (!p) continue;
    const md = obj(o.metadata);
    const raw = str(md.lastModDate);
    const ms = raw === undefined ? NaN : Date.parse(raw);
    const known = !Number.isNaN(ms);
    out.push({ log: { path: p, kind: deviceReportKind(p), size: num(md.size), modified: known ? localStamp(ms) : raw }, ms: known ? ms : -Infinity });
  }
  return out.sort((x, y) => y.ms - x.ms).map((x) => x.log);
}

const TRACE_NOTE =
  "tailspin files are binary traces for Instruments or spindump; copy it off with `xcrun devicectl device copy from --domain-type systemCrashLogs` to open it there.";

/**
 * Copies of device reports, so paging through one doesn't copy it off the device again. Keyed by
 * device, path, size and modification time; the folder lives as long as the server. A binary file
 * isn't kept, only the fact that it is binary.
 */
let cacheDir: string | undefined;
let cacheSeq = 0;
const CACHE_MAX = 64;
const cached = new Map<string, Promise<{ file?: string }>>();

/** Remove the copied reports. Registered for process exit when the first copy is made; safe to call again. */
export function removeDeviceReportCache(): void {
  if (cacheDir !== undefined) rmSync(cacheDir, { recursive: true, force: true });
  cacheDir = undefined;
  cached.clear();
}

async function reportCacheDir(): Promise<string> {
  if (cacheDir === undefined) {
    cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "console-mcp-device-reports-"));
    process.once("exit", removeDeviceReportCache);
  }
  return cacheDir;
}

/** True when the start of a file is not text: a NUL byte or bytes that aren't UTF-8. */
function looksBinary(head: Buffer): boolean {
  if (head.includes(0)) return true;
  try {
    // stream: a character cut off at the end of the sample is not an error.
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
    return false;
  } catch {
    return true;
  }
}

async function readHead(file: string, bytes: number): Promise<Buffer> {
  const fh = await fs.open(file, "r");
  try {
    const head = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(head, 0, bytes, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * Copy a report off the device into the cache (once per device, path, size and time). Returns the
 * copy's path, or no path when the report is binary.
 */
function copyReport(udid: string, f: DeviceCrashLog): Promise<{ file?: string }> {
  const key = JSON.stringify([udid, f.path, f.size, f.modified]);
  let p = cached.get(key);
  if (p === undefined) {
    p = (async () => {
      const dest = path.join(await reportCacheDir(), `${++cacheSeq}-${path.basename(f.path)}`);
      try {
        await devicectl(
          ["device", "copy", "from", "--device", udid, "--domain-type", "systemCrashLogs", "--source", f.path, "--destination", dest],
          120_000,
        );
        if (!looksBinary(await readHead(dest, 8192))) return { file: dest };
      } catch (e) {
        await fs.rm(dest, { force: true });
        throw e;
      }
      await fs.rm(dest, { force: true });
      return {};
    })();
    cached.set(key, p);
    // A failed copy is tried again next time.
    p.catch(() => cached.delete(key));
    // Keep the folder bounded: forget the oldest copy.
    if (cached.size > CACHE_MAX) {
      const [oldKey, old] = cached.entries().next().value ?? [];
      if (oldKey !== undefined && old !== undefined) {
        cached.delete(oldKey);
        old.then((o) => (o.file !== undefined ? fs.rm(o.file, { force: true }) : undefined)).catch(() => undefined);
      }
    }
  }
  return p;
}

/** Copy one crash log off the device (only paths that the device lists) and return its text. */
export async function readDeviceCrashLog(device: string, relPath: string): Promise<string> {
  const { udid } = await resolveReportDevice(device);
  const known = (await listDeviceCrashLogs(udid)).find((f) => f.path === relPath);
  if (!known) throw new Error(`No crash log ${relPath} on ${device}`);
  if (known.kind === "trace") throw new Error(`${relPath} can't be read as text: ${TRACE_NOTE}`);
  const { file } = await copyReport(udid, known);
  if (file === undefined) throw new Error(`${relPath} is a binary file; it can't be read as text.`);
  return await fs.readFile(file, "utf8");
}
