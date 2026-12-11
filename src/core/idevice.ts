/**
 * Live logs and log archives from connected iPhones/iPads: through pymobiledevice3 when it is
 * installed (see pmd3.ts), otherwise through libimobiledevice's `idevicesyslog`
 * (install with `brew install libimobiledevice`).
 */
import { execFile, spawn } from "node:child_process";
import { track } from "./children.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { resolvePhysicalDevice } from "./devicectl.js";
import { findPmd3, type Pmd3Target } from "./pmd3.js";

const SEARCH_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];
const INSTALL_HINT = "Install it with `brew install libimobiledevice`, or set CONSOLE_MCP_IDEVICE_DIR to the folder that has idevicesyslog.";

async function findTool(name: string): Promise<string> {
  const dirs = process.env.CONSOLE_MCP_IDEVICE_DIR ? [process.env.CONSOLE_MCP_IDEVICE_DIR] : SEARCH_DIRS;
  for (const d of dirs) {
    const p = path.join(d, name);
    try {
      await fs.access(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  throw new Error(`${name} not found in ${dirs.join(", ")}. ${INSTALL_HINT}`);
}

function runText(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    track(
      execFile(bin, args, { timeout: 20_000 }, (err, stdout, stderr) =>
        err ? reject(new Error(`${path.basename(bin)} failed: ${stderr.trim() || err.message}`)) : resolve(stdout),
      ),
    ),
  );
}

export interface DeviceTarget {
  udid: string;
  name?: string;
  network: boolean;
}

const WATCH_ERROR = (name: string) =>
  `${name} is an Apple Watch. Its live log can't be streamed: only Console.app can, through the iPhone with private Apple access. ` +
  "Its crash reports are on the iPhone (list_device_crash_reports, ProxiedDevice-*/ paths).";

/** Which program reads a device's log, and how it reaches the device. */
export type DeviceBackend = ({ kind: "pymobiledevice3" } & Pmd3Target) | ({ kind: "idevicesyslog" } & DeviceTarget);

/**
 * pymobiledevice3 when it is installed: through Xcode's CoreDevice connection for any device
 * devicectl knows (remotepairingd brings the tunnel up when it is idle), otherwise through
 * usbmuxd. Without it, idevicesyslog.
 */
export async function resolveDeviceBackend(device: string): Promise<DeviceBackend> {
  const bin = await findPmd3();
  if (!bin) return { kind: "idevicesyslog", ...(await resolveDeviceTarget(device)) };
  let d: Awaited<ReturnType<typeof resolvePhysicalDevice>>;
  try {
    d = await resolvePhysicalDevice(device);
  } catch (e) {
    // devicectl (Xcode) may be missing or not know the device: a UDID can still be tried through usbmuxd.
    if (!/^[0-9A-Fa-f-]{24,40}$/.test(device)) throw e;
    return { kind: "pymobiledevice3", bin, udid: device, native: false };
  }
  if (d.platform === "watchOS") throw new Error(WATCH_ERROR(d.name ?? device));
  return { kind: "pymobiledevice3", bin, udid: d.udid, name: d.name, native: true };
}

/** Resolve a device name or UDID to how libimobiledevice can reach it (USB or Wi-Fi). */
export async function resolveDeviceTarget(device: string): Promise<DeviceTarget> {
  const idevice_id = await findTool("idevice_id");
  const usb = (await runText(idevice_id, ["-l"])).split("\n").map((s) => s.trim()).filter(Boolean);
  const net = (await runText(idevice_id, ["-n"])).split("\n").map((s) => s.trim()).filter(Boolean);
  let udid = device;
  let name: string | undefined;
  let platform: string | undefined;
  try {
    const d = await resolvePhysicalDevice(device);
    udid = d.udid;
    name = d.name;
    platform = d.platform;
  } catch (e) {
    // devicectl may not know a device libimobiledevice can reach by UDID.
    if (!usb.includes(device) && !net.includes(device)) throw e;
  }
  if (usb.includes(udid)) return { udid, name, network: false };
  if (net.includes(udid)) return { udid, name, network: true };
  if (platform === "watchOS") throw new Error(WATCH_ERROR(name ?? device));
  throw new Error(
    `${name ?? device} is not reachable for log streaming through idevicesyslog. Connect it by USB, or turn on Wi-Fi sync and keep it on the same network. ` +
      "Or install pymobiledevice3 (`pipx install pymobiledevice3`), which also reaches a device Xcode is connected to over Wi-Fi.",
  );
}

export async function syslogCommand(t: DeviceTarget): Promise<{ bin: string; args: string[] }> {
  const bin = await findTool("idevicesyslog");
  // -x: exit when the device disconnects, so a session ends instead of hanging.
  return { bin, args: ["-u", t.udid, ...(t.network ? ["-n"] : []), "--no-colors", "-x"] };
}

export interface SyslogEntry {
  time: string;
  type: string;
  process: string;
  pid: number;
  sender?: string;
  message: string;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// "Dec  9 19:10:09.808230 backboardd(BackBoardHIDEventProcessors)[78] <Debug>: message"
const HEADER = /^([A-Z][a-z]{2}) +(\d{1,2}) (\d\d:\d\d:\d\d(?:\.\d+)?) (.+?)(?:(?<! )\(([^()]*)\))?\[(\d+)\] <([A-Za-z]+)>: ?(.*)$/;
const TYPES: Record<string, string> = { Notice: "Default", Info: "Info", Debug: "Debug", Error: "Error", Fault: "Fault" };

/** Device lines carry no year or time zone: use the year that puts the entry closest to now (device local time). */
function stamp(mon: string, day: string, time: string): string {
  const m = MONTHS.indexOf(mon);
  const now = new Date();
  // e.g. a "Dec" line read in early January is last year's; a "Jan" line read late on Dec 31 (device clock
  // a little ahead) is next year's.
  let year = now.getFullYear();
  if (m > now.getMonth() + 1) year--;
  else if (m === 0 && now.getMonth() === 11) year++;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${year}-${p(m + 1)}-${p(Number(day))} ${time}`;
}

/**
 * Parses idevicesyslog output. Messages can span several lines, so an entry is
 * emitted when the next header line arrives (or on flush).
 */
export class SyslogParser {
  private pending: SyslogEntry | null = null;
  constructor(
    private readonly take: (e: SyslogEntry) => void,
    private readonly maxMsgChars: number,
  ) {}

  line(raw: string) {
    const l = raw.replace(/\r$/, "");
    const m = HEADER.exec(l);
    if (m) {
      this.flush();
      this.pending = {
        time: stamp(m[1], m[2], m[3]),
        type: TYPES[m[7]] ?? m[7],
        process: m[4],
        pid: Number(m[6]),
        sender: m[5] || undefined,
        message: m[8],
      };
      return;
    }
    // Status lines like "[connected:UDID]" / "[disconnected]"
    if (/^\[(dis)?connected(:[^\]]*)?\]$/.test(l.trim())) return;
    if (this.pending && this.pending.message.length < this.maxMsgChars) this.pending.message += "\n" + l;
  }

  flush() {
    const e = this.pending;
    this.pending = null;
    if (!e) return;
    if (e.message.length > this.maxMsgChars) e.message = e.message.slice(0, this.maxMsgChars) + "…[truncated]";
    this.take(e);
  }
}

/**
 * Pull the device's log store as a .logarchive (no root needed, unlike `log collect --device`).
 * The device decides how much it sends; on a busy phone this is hundreds of MB and takes minutes.
 */
export async function collectDeviceArchive(t: DeviceTarget, output: string, startUnix: number | undefined, timeoutMs: number) {
  const bin = await findTool("idevicesyslog");
  await fs.mkdir(output);
  const args = ["-u", t.udid, ...(t.network ? ["-n"] : []), "archive", "-"];
  if (startUnix !== undefined) args.push("--start-time", String(startUnix));
  try {
    await new Promise<void>((resolve, reject) => {
      const src = track(spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] }));
      const tar = track(spawn("/usr/bin/tar", ["-x", "-f", "-", "-C", output], { stdio: ["pipe", "ignore", "pipe"] }));
      let err = "";
      src.stderr.on("data", (c: Buffer) => (err += c.toString()));
      tar.stderr.on("data", (c: Buffer) => (err += c.toString()));
      // tar may exit before reading everything; its exit code reports that, not an EPIPE here.
      tar.stdin.on("error", () => {});
      src.stdout.pipe(tar.stdin);
      // The first problem wins; settle only once both processes are gone, so none outlives a failure
      // and nothing still writes into `output` while it is removed.
      let failure: Error | undefined;
      let srcExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      let tarExit: number | null | undefined;
      const settle = () => {
        if (srcExit === undefined || tarExit === undefined) return;
        clearTimeout(timer);
        if (failure) reject(failure);
        else if (srcExit.code !== 0) {
          reject(new Error(`idevicesyslog archive failed: ${err.trim() || (srcExit.signal ? `killed by ${srcExit.signal}` : `exit ${srcExit.code}`)}`));
        } else if (tarExit !== 0) reject(new Error(`Unpacking the device archive failed: ${err.trim() || `tar exit ${tarExit}`}`));
        else resolve();
      };
      const timer = setTimeout(() => {
        failure ??= new Error(`Device archive took longer than ${timeoutMs / 1000}s`);
        src.kill("SIGTERM");
        tar.kill("SIGKILL");
      }, timeoutMs);
      src.on("error", (e) => {
        failure ??= e;
        srcExit ??= { code: null, signal: null };
        tar.kill("SIGKILL");
        settle();
      });
      tar.on("error", (e) => {
        failure ??= e;
        tarExit ??= null;
        src.kill("SIGKILL");
        src.stdout.destroy();
        settle();
      });
      src.on("close", (code, signal) => {
        srcExit ??= { code, signal };
        settle();
      });
      tar.on("close", (c) => {
        tarExit ??= c;
        if (srcExit === undefined) {
          if (c !== 0 || failure) {
            // tar gave up (or was stopped): stop idevicesyslog, which would otherwise block on the full pipe forever.
            failure ??= new Error(`Unpacking the device archive failed: ${err.trim() || `tar exit ${c}`}`);
            src.kill("SIGKILL");
            src.stdout.destroy();
          } else src.stdout.resume(); // tar read the whole archive; let idevicesyslog finish on its own
        }
        settle();
      });
    });
    const st = await fs.readdir(output);
    if (!st.includes("Info.plist")) throw new Error("The device sent an archive without Info.plist; it can't be read");
  } catch (e) {
    await fs.rm(output, { recursive: true, force: true });
    throw e;
  }
}
