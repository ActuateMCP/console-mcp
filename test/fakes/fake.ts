#!/usr/bin/env node
/**
 * Fake `log`, `xcrun` (devicectl / simctl), `pymobiledevice3`, `idevicesyslog` and `idevice_id` for the end-to-end tests.
 * Wrappers made by test/helpers/env.ts run `node fake.js <role> ...args`.
 *
 * Environment:
 * - FAKE_FIXTURES: the test/fixtures folder
 * - FAKE_STATE: a temp folder; every run records its pid in pids/<pid> and its argv in calls.jsonl
 *
 * Everything it prints is synthetic.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BOOTED_SIM, DEVICE_NAME, DEVICE_UDID, SHUTDOWN_SIM, WATCH_NAME, WATCH_UDID } from "../helpers/constants.js";

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

const FIXTURES = process.env.FAKE_FIXTURES ?? "";
const STATE = process.env.FAKE_STATE ?? "";

const [role = "", ...args] = process.argv.slice(2);

if (STATE) {
  mkdirSync(path.join(STATE, "pids"), { recursive: true });
  writeFileSync(path.join(STATE, "pids", String(process.pid)), role);
  appendFileSync(path.join(STATE, "calls.jsonl"), JSON.stringify({ role, args }) + "\n");
}

// The reader may go away (killed server); exit quietly instead of crashing on EPIPE.
process.stdout.on("error", () => process.exit(0));

function out(line: string) {
  process.stdout.write(line + "\n");
}

function fail(msg: string, code: number): never {
  process.stderr.write(msg + "\n");
  process.exit(code);
}

function flag(list: string[], name: string): string | undefined {
  const i = list.indexOf(name);
  return i >= 0 ? list[i + 1] : undefined;
}

// ---------------------------------------------------------------- times

const p2 = (n: number, w = 2) => String(n).padStart(w, "0");

/** This machine's local time in `log`'s format: 2026-01-15 10:00:00.123456-0500 */
function logStamp(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  return (
    `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}` +
    `.${p2(d.getMilliseconds(), 3)}000${sign}${p2(Math.floor(a / 60))}${p2(a % 60)}`
  );
}

const TIME = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?)?\s*(?:([+-])(\d\d)(\d\d))?$/;

/** Epoch ms of `log`-style times, with or without an offset (without: local time). */
function parseTime(s: string): number | undefined {
  const m = TIME.exec(s.trim());
  if (!m) return undefined;
  const n = (i: number) => Number(m[i] ?? 0);
  const ms = m[7] ? Number(`0.${m[7]}`) * 1000 : 0;
  if (m[8]) {
    const off = (m[8] === "-" ? -1 : 1) * (n(9) * 60 + n(10));
    return Date.UTC(n(1), n(2) - 1, n(3), n(4), n(5), n(6)) + ms - off * 60_000;
  }
  return new Date(n(1), n(2) - 1, n(3), n(4), n(5), n(6)).getTime() + ms;
}

// ---------------------------------------------------------------- a small NSPredicate subset

/** Split on `sep` where it is outside quotes and parentheses. */
function splitTop(s: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && s.startsWith(sep, i)) {
      parts.push(s.slice(start, i));
      start = i + sep.length;
      i += sep.length - 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

/** Whether the whole string is wrapped in one pair of parentheses. */
function wrapped(s: string): boolean {
  if (!s.startsWith("(") || !s.endsWith(")")) return false;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0 && i < s.length - 1) return false;
    }
  }
  return true;
}

function fieldValue(e: Json, field: string): string | undefined {
  const v = (k: string) => {
    const x = e[k];
    return typeof x === "string" || typeof x === "number" ? String(x) : undefined;
  };
  switch (field) {
    case "process":
      return path.basename(v("processImagePath") ?? "");
    case "processID":
      return v("processID");
    case "threadIdentifier":
      return v("threadID");
    default:
      return v(field);
  }
}

function evalPred(pred: string, e: Json): boolean {
  let p = pred.trim();
  while (wrapped(p)) p = p.slice(1, -1).trim();
  const and = splitTop(p, " AND ");
  if (and.length > 1) return and.every((t) => evalPred(t, e));
  const or = splitTop(p, " OR ");
  if (or.length > 1) return or.some((t) => evalPred(t, e));
  if (p.startsWith("NOT ")) return !evalPred(p.slice(4), e);
  const m = /^(\w+) (==|CONTAINS\[c\]|ENDSWITH\[c\]) (.+)$/.exec(p);
  if (!m) return true; // not understood: don't filter
  const raw = m[3].trim();
  const want = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, "$1") : raw;
  const have = fieldValue(e, m[1]) ?? "";
  if (m[2] === "==") return m[1] === "messageType" ? have.toLowerCase() === want.toLowerCase() : have === want;
  if (m[2] === "CONTAINS[c]") return have.toLowerCase().includes(want.toLowerCase());
  return have.toLowerCase().endsWith(want.toLowerCase());
}

function checkPredicate(pred: string | undefined) {
  if (pred?.includes("BOGUS")) fail(`log: Invalid predicate: Unable to parse the format string "${pred}"`, 64);
}

// ---------------------------------------------------------------- log show / stream / collect

function logShow(a: string[]) {
  const archive = a[1] !== undefined && !a[1].startsWith("--") ? a[1] : undefined;
  const pred = flag(a, "--predicate");
  checkPredicate(pred);
  let file = path.join(FIXTURES, "show.ndjson");
  if (archive !== undefined) {
    if (!existsSync(archive)) fail(`log: Could not open log archive at ${archive}`, 1);
    const inArchive = path.join(archive, "entries.ndjson");
    if (existsSync(inArchive)) file = inArchive;
  }
  const info = a.includes("--info") || a.includes("--debug");
  const debug = a.includes("--debug");
  const startArg = flag(a, "--start");
  const endArg = flag(a, "--end");
  const start = startArg !== undefined ? parseTime(startArg) : undefined;
  const end = endArg !== undefined ? parseTime(endArg) : undefined;
  if (startArg !== undefined && start === undefined) fail(`log: Could not parse start date ${startArg}`, 64);
  let count = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed)) continue;
    const type = parsed.messageType;
    if (type === "Info" && !info) continue;
    if (type === "Debug" && !debug) continue;
    const ts = typeof parsed.timestamp === "string" ? parseTime(parsed.timestamp) : undefined;
    if (start !== undefined && (ts === undefined || ts < start)) continue;
    if (end !== undefined && (ts === undefined || ts > end)) continue;
    if (pred !== undefined && !evalPred(pred, parsed)) continue;
    out(line); // the original text, so 64-bit IDs stay as written
    count++;
  }
  out(JSON.stringify({ count, finished: 1 }));
}

function streamEntry(proc: string, pid: number, message: string, type = "Default"): string {
  return JSON.stringify({
    timezoneName: "",
    messageType: type,
    eventType: "logEvent",
    subsystem: "com.example.app",
    category: "stream",
    threadID: 7000 + pid,
    processImagePath: `/Applications/${proc}.app/Contents/MacOS/${proc}`,
    senderImagePath: `/Applications/${proc}.app/Contents/MacOS/${proc}`,
    timestamp: logStamp(new Date()),
    eventMessage: message,
    traceID: 0,
    processID: pid,
  });
}

/**
 * `log stream`. What it emits depends on the process named in the predicate:
 * - BurstN: N entries at once, then nothing
 * - Repeat: 5 identical entries at once
 * - Ready: "starting up", "ExampleApp ready", then a heartbeat every 200 ms
 * - Delayed: "warming up 1..4" every 150 ms, "server ready" at ~900 ms, then heartbeats every 300 ms
 * - Exits: 3 entries, then exits 0 by itself
 * - Fails: writes an error and exits 1 after ~100 ms
 * - anything else / no predicate: "tick N" every 100 ms from two processes
 * On SIGINT/SIGTERM it writes one last entry ("final line after SIGINT") and exits 0, like `log` flushing.
 */
function logStream(a: string[]) {
  const pred = flag(a, "--predicate");
  checkPredicate(pred);
  const scenario = pred !== undefined ? (/process == "([^"]+)"/.exec(pred)?.[1] ?? "") : "";
  out(`Filtering the log data using "${pred ?? ""}"`);
  const emit = (line: string) => {
    const parsed: unknown = JSON.parse(line);
    if (pred === undefined || (isRecord(parsed) && evalPred(pred, parsed))) out(line);
  };
  const name = scenario || "ExampleApp";
  const stop = () => {
    emit(streamEntry(name, 500, "final line after SIGINT"));
    process.stdout.write("", () => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // Keep running until signalled.
  setInterval(() => {}, 60_000);

  const burst = /^Burst(\d+)$/.exec(scenario);
  if (burst) {
    for (let i = 1; i <= Number(burst[1]); i++) emit(streamEntry(scenario, 500, `burst ${i}`));
    return;
  }
  switch (scenario) {
    case "Repeat":
      for (let i = 0; i < 5; i++) emit(streamEntry("Repeat", 500, "same message"));
      return;
    case "Ready": {
      emit(streamEntry("Ready", 500, "starting up"));
      emit(streamEntry("Ready", 500, "ExampleApp ready"));
      let n = 0;
      setInterval(() => emit(streamEntry("Ready", 500, `heartbeat ${++n}`)), 200);
      return;
    }
    case "Delayed": {
      let n = 0;
      const warm = setInterval(() => {
        emit(streamEntry("Delayed", 501, `warming up ${++n}`));
        if (n >= 4) clearInterval(warm);
      }, 150);
      setTimeout(() => {
        emit(streamEntry("Delayed", 501, "server ready"));
        let h = 0;
        setInterval(() => emit(streamEntry("Delayed", 501, `heartbeat ${++h}`)), 300);
      }, 900);
      return;
    }
    case "Exits":
      for (let i = 1; i <= 3; i++) emit(streamEntry("Exits", 502, `last words ${i}`));
      process.stdout.write("", () => process.exit(0));
      return;
    case "Fails":
      setTimeout(() => fail("log: stream broke (synthetic failure)", 1), 100);
      return;
    default: {
      let n = 0;
      setInterval(() => {
        n++;
        emit(streamEntry(n % 2 ? "ExampleApp" : "OtherDaemon", n % 2 ? 4242 : 77, `tick ${n}`, n % 5 === 0 ? "Error" : "Default"));
      }, 100);
    }
  }
}

function logCollect(a: string[]) {
  const output = flag(a, "--output");
  if (output === undefined) fail("log: --output is required", 64);
  if (existsSync(output)) fail(`log: ${output} already exists`, 74);
  mkdirSync(output);
  writeFileSync(path.join(output, "Info.plist"), "<plist><dict/></plist>\n");
}

function runLog(a: string[]) {
  switch (a[0]) {
    case "show":
      return logShow(a);
    case "stream":
      return logStream(a);
    case "collect":
      return logCollect(a);
    default:
      fail(`log: unknown command ${a[0] ?? ""}`, 64);
  }
}

// ---------------------------------------------------------------- xcrun devicectl / simctl

const DEVICES = [
  {
    hardwareProperties: { udid: DEVICE_UDID, platform: "iOS", productType: "iPhone00,0", reality: "physical" },
    deviceProperties: { name: DEVICE_NAME, osVersionNumber: "26.0" },
    connectionProperties: { tunnelState: "connected", transportType: "wired", pairingState: "paired" },
  },
  {
    hardwareProperties: { udid: WATCH_UDID, platform: "watchOS", productType: "Watch0,0", reality: "physical" },
    deviceProperties: { name: WATCH_NAME, osVersionNumber: "26.0" },
    connectionProperties: { tunnelState: "unavailable", pairingState: "paired" },
  },
  {
    hardwareProperties: { udid: BOOTED_SIM, platform: "iOS", reality: "simulated" },
    deviceProperties: { name: "Test Sim" },
    connectionProperties: {},
  },
];

const DEVICE_FILES = [
  { relativePath: "ExampleApp-2026-01-15-100005.ips", metadata: { size: 4000, lastModDate: "2026-01-15T15:00:06Z" } },
  { relativePath: "ProxiedDevice-ExampleWatch/WatchApp-2026-01-14-090000.ips", metadata: { size: 300, lastModDate: "2026-01-14T14:00:00Z" } },
  { relativePath: "Retired", resources: { isDirectory: true }, metadata: { lastModDate: "2026-01-16T00:00:00Z" } },
];

function devicectl(a: string[]) {
  const jsonOut = flag(a, "--json-output");
  if (jsonOut === undefined) fail("devicectl: this fake needs --json-output", 64);
  const write = (doc: Json) => writeFileSync(jsonOut, JSON.stringify(doc));
  const failed = (msg: string): never => {
    write({ info: { outcome: "failed" }, error: { userInfo: { NSLocalizedDescription: { string: msg } } } });
    fail(`ERROR: ${msg}`, 1);
  };
  const cmd = a.slice(0, 3).join(" ");
  if (cmd.startsWith("list devices")) return write({ info: { outcome: "success" }, result: { devices: DEVICES } });
  const device = flag(a, "--device");
  if (device !== DEVICE_UDID) failed(`The specified device was not found (${device ?? "none"}).`);
  if (cmd === "device info files") return write({ info: { outcome: "success" }, result: { files: DEVICE_FILES } });
  if (cmd === "device copy from") {
    const src = flag(a, "--source") ?? "";
    const dest = flag(a, "--destination") ?? "";
    const file = path.join(FIXTURES, "device-reports", src);
    if (!existsSync(file)) failed(`No such file ${src}`);
    copyFileSync(file, dest);
    return write({ info: { outcome: "success" }, result: {} });
  }
  failed(`unsupported devicectl command: ${cmd}`);
}

function simctl(a: string[]) {
  if (a[0] === "list") {
    out(
      JSON.stringify({
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
            { udid: BOOTED_SIM, name: "Test Sim", state: "Booted", isAvailable: true },
            { udid: SHUTDOWN_SIM, name: "Off Sim", state: "Shutdown", isAvailable: true },
            { udid: "33333333-3333-3333-3333-333333333333", name: "Broken Sim", state: "Shutdown", isAvailable: false },
          ],
        },
      }),
    );
    return;
  }
  if (a[0] === "spawn") {
    if (a[1] !== BOOTED_SIM) fail("Unable to locate device set / device is not booted", 149);
    if (a[2] !== "log") fail(`fake simctl spawn only runs log, not ${a[2] ?? ""}`, 1);
    return runLog(a.slice(3));
  }
  fail(`unsupported simctl command: ${a[0] ?? ""}`, 1);
}

// ---------------------------------------------------------------- libimobiledevice

function ideviceSyslog(a: string[]) {
  const udid = flag(a, "-u");
  if (udid !== DEVICE_UDID) fail(`ERROR: Device ${udid ?? ""} not found!`, 1);
  if (a.includes("archive")) {
    // A tar stream holding an Info.plist, like `idevicesyslog archive -`.
    const src = path.join(STATE, "archive-src");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "Info.plist"), "<plist><dict/></plist>\n");
    const r = spawnSync("/usr/bin/tar", ["-c", "-f", "-", "-C", src, "Info.plist"], { stdio: ["ignore", "inherit", "inherit"] });
    process.exit(r.status ?? 1);
  }
  const stop = () => {
    out("[disconnected]");
    process.stdout.write("", () => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  for (const l of readFileSync(path.join(FIXTURES, "device-syslog.txt"), "utf8").split("\n")) if (l) out(l);
  let n = 0;
  setInterval(() => out(`Jan 15 10:00:01.${p2(++n % 1000, 3)}000 ExampleApp[100] <Notice>: device heartbeat ${n}`), 200);
}

// ---------------------------------------------------------------- pymobiledevice3

/** This machine's local time without an offset, as pymobiledevice3 prints it: 2026-01-15T10:00:00.123456 */
function pmd3Stamp(d: Date): string {
  return (
    `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}` +
    `.${p2(d.getMilliseconds(), 3)}000`
  );
}

function pmd3Error(msg: string): never {
  // Its log format: "<date> <time> <host> <logger>[pid] LEVEL message", then a hint line.
  process.stderr.write(`2026-01-15 10:00:00 test-host pymobiledevice3.__main__[${process.pid}] ERROR ${msg}\n`);
  process.stderr.write(`2026-01-15 10:00:00 test-host pymobiledevice3.__main__[${process.pid}] INFO Run again with -v for the full traceback\n`);
  process.exit(1);
}

function pmd3(a: string[]) {
  if (a[0] !== "syslog") pmd3Error(`fake pymobiledevice3 only does syslog, not ${a[0] ?? ""}`);
  const udid = flag(a, "--udid");
  if (udid !== DEVICE_UDID) {
    pmd3Error(a.includes("--native") ? `Device not found: remotepairingd reported no device matching udid ${udid ?? ""}.` : `Device not found: usbmux has no device matching udid ${udid ?? ""}`);
  }
  if (a[1] === "collect") {
    const output = a.at(-1) ?? "";
    if (existsSync(output)) pmd3Error(`Invalid value for 'OUT': Path '${output}' already exists.`);
    mkdirSync(output);
    writeFileSync(path.join(output, "Info.plist"), "<plist><dict/></plist>\n");
    process.exit(0);
  }
  if (a[1] !== "live" || flag(a, "--format") !== "json") pmd3Error("fake pymobiledevice3 needs `syslog live --format json`");
  const noDebug = a.includes("--no-debug");
  const noInfo = a.includes("--no-info");
  const entry = (level: string, proc: string, pid: number, msg: string, label?: { subsystem: string; category: string }, image?: string) => {
    if ((level === "DEBUG" && noDebug) || (level === "INFO" && noInfo)) return;
    out(
      JSON.stringify({
        pid,
        procid: pid,
        thread_id: 4242,
        timestamp: pmd3Stamp(new Date()),
        level,
        image_name: image ?? `/private/var/containers/Bundle/Application/X/${proc}.app/${proc}`,
        image_offset: 1234,
        image_uuid: "AAAAAAAA-0000-0000-0000-000000000001",
        process_image_uuid: "AAAAAAAA-0000-0000-0000-000000000002",
        filename: `/private/var/containers/Bundle/Application/X/${proc}.app/${proc}`,
        mach_timestamp: 1,
        message: msg,
        label: label ?? null,
      }),
    );
  };
  const stop = (code: number) => () => process.stdout.write("", () => process.exit(code));
  process.on("SIGINT", stop(130));
  process.on("SIGTERM", stop(143));
  out("not json: a banner line");
  entry("NOTICE", "ExampleApp", 100, "app launched", { subsystem: "com.example.app", category: "lifecycle" });
  entry("ERROR", "ExampleApp", 100, "network request failed\nsecond line", { subsystem: "com.example.app", category: "network" }, "/System/Library/Frameworks/CFNetwork.framework/CFNetwork");
  entry("INFO", "ExampleApp", 100, "cache warmed", { subsystem: "com.example.app", category: "cache" });
  entry("DEBUG", "ExampleApp", 100, "frame drawn", { subsystem: "com.example.app", category: "ui" });
  entry("FAULT", "exampled", 55, "daemon fault", { subsystem: "com.example.daemon", category: "core" });
  entry("USER_ACTION", "ExampleApp", 100, "button tapped");
  let n = 0;
  setInterval(() => entry("NOTICE", "ExampleApp", 100, `device heartbeat ${++n}`, { subsystem: "com.example.app", category: "heartbeat" }), 200);
}

function ideviceId(a: string[]) {
  if (a[0] === "-l") out(DEVICE_UDID);
  // -n (network devices): none
}

switch (role) {
  case "log":
    runLog(args);
    break;
  case "xcrun":
    if (args[0] === "devicectl") devicectl(args.slice(1));
    else if (args[0] === "simctl") simctl(args.slice(1));
    else fail(`xcrun: unsupported tool ${args[0] ?? ""}`, 72);
    break;
  case "pymobiledevice3":
    pmd3(args);
    break;
  case "idevicesyslog":
    ideviceSyslog(args);
    break;
  case "idevice_id":
    ideviceId(args);
    break;
  default:
    fail(`fake: unknown role ${role}`, 2);
}
