/**
 * Regression tests from pre-publication QA of the device and simulator paths: archive paths that are
 * files, echoed device predicates, simulator UDID case and ambiguous names, empty source selectors,
 * no-entries hints, list_devices rows, and device crash reports (binary traces, the copy cache, Watches).
 */
import assert from "node:assert/strict";
import { promises as fs, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { buildPredicate } from "../src/core/filters.js";
import { noEntriesHint } from "../src/core/run.js";
import { DEVICE_NAME, DEVICE_UDID, WATCH_NAME } from "./helpers/constants.js";
import { isRecord, messages, num, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Synthetic simulators: one booted (UDID with hex letters), two shut-down ones with the same name on different runtimes. */
const SIM_BOOTED = "ABCDEF01-0000-4000-8000-00000000000A";
const SIM_DUP_OLD = "ABCDEF01-0000-4000-8000-00000000000B";
const SIM_DUP_NEW = "ABCDEF01-0000-4000-8000-00000000000C";

/** Synthetic device crash-log folder. */
const TEXT_REPORT = "ExampleApp-2026-01-15-100005.ips";
const BINARY_REPORT = "Opaque-2026-01-15-100006.ips";
const TRACE = "Traces/example-trace_2026-01-15-100007.tailspin";

/**
 * Stands in for `xcrun simctl list|spawn` and `xcrun devicectl device info files|copy from`; the
 * harness's fake handles everything else. argv: <files dir> <copies log> <fake log> <tool> ...
 */
const XCRUN_FAKE = `
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
const [filesDir, copiesLog, fakeLog, tool, ...a] = process.argv.slice(2);
const flag = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
if (tool === "simctl" && a[0] === "list") {
  console.log(JSON.stringify({ devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
      { udid: "${SIM_DUP_OLD}", name: "Dup Phone", state: "Shutdown", isAvailable: true },
    ],
    "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [
      { udid: "${SIM_BOOTED}", name: "Live Phone", state: "Booted", isAvailable: true },
      { udid: "${SIM_DUP_NEW}", name: "Dup Phone", state: "Shutdown", isAvailable: true },
    ],
  } }));
  process.exit(0);
}
if (tool === "simctl" && a[0] === "spawn") {
  if (a[1] !== "${SIM_BOOTED}") { process.stderr.write("Invalid device: " + a[1] + "\\n"); process.exit(148); }
  const r = spawnSync(fakeLog, a.slice(3), { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
const out = flag("--json-output");
const write = (doc) => fs.writeFileSync(out, JSON.stringify(doc));
const cmd = a.slice(0, 3).join(" ");
if (cmd === "device info files") {
  const files = [];
  for (const rel of ${JSON.stringify([TEXT_REPORT, BINARY_REPORT, TRACE])}) {
    const st = fs.statSync(path.join(filesDir, rel));
    files.push({ relativePath: rel, metadata: { size: st.size, lastModDate: "2026-01-15T16:00:00Z" } });
  }
  write({ info: { outcome: "success" }, result: { files } });
} else if (cmd === "device copy from") {
  fs.appendFileSync(copiesLog, flag("--source") + "\\n");
  fs.copyFileSync(path.join(filesDir, flag("--source")), flag("--destination"));
  write({ info: { outcome: "success" }, result: {} });
} else {
  process.stderr.write("unexpected: " + tool + " " + a.join(" ") + "\\n");
  process.exit(1);
}
`;

let h: Harness;
let tmp = "";
let copiesLog = "";
const savedTmp = process.env.TMPDIR;

before(async () => {
  // The server's temp folder (device-report copies) goes here, so the test can check it is cleaned up.
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "console-mcp-qa-devices-")));
  process.env.TMPDIR = tmp;
  h = await startHarness();
  const bin = path.join(h.dir, "bin");
  const filesDir = path.join(h.dir, "device-files");
  await fs.mkdir(path.join(filesDir, "Traces"), { recursive: true });
  // A long text report (pages with max_chars), one with a NUL byte, and a tailspin trace.
  await fs.writeFile(path.join(filesDir, TEXT_REPORT), "Synthetic report line\n".repeat(400));
  await fs.writeFile(path.join(filesDir, BINARY_REPORT), Buffer.from([0x62, 0x70, 0x6c, 0x00, 0xff, 0x01, 0x02]));
  await fs.writeFile(path.join(filesDir, TRACE), Buffer.from([0x00, 0x03, 0xef, 0xbf, 0xbd]));
  copiesLog = path.join(h.dir, "copies.log");
  const script = path.join(h.dir, "xcrun-fake.mjs");
  await fs.writeFile(script, XCRUN_FAKE);
  await fs.rename(path.join(bin, "xcrun"), path.join(bin, "xcrun-orig"));
  const node = shQuote(process.execPath);
  const fake = `exec ${node} ${shQuote(script)} ${shQuote(filesDir)} ${shQuote(copiesLog)} ${shQuote(path.join(bin, "log"))} "$@"`;
  await fs.writeFile(
    path.join(bin, "xcrun"),
    "#!/bin/sh\n" +
      `if [ "$1" = simctl ]; then ${fake}; fi\n` +
      `if [ "$1" = devicectl ] && [ "$2" = device ] && [ "$3" != list ]; then ${fake}; fi\n` +
      `exec ${shQuote(path.join(bin, "xcrun-orig"))} "$@"\n`,
  );
  await fs.chmod(path.join(bin, "xcrun"), 0o755);
});

after(async () => {
  await h.close();
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  const left = readdirSync(tmp);
  await fs.rm(tmp, { recursive: true, force: true });
  assert.deepEqual(left, [], "the server left temp files behind");
});

const copies = async () => (await fs.readFile(copiesLog, "utf8").catch(() => "")).split("\n").filter(Boolean);

describe("archive must be a .logarchive folder", () => {
  it("refuses an ordinary file with a short error, not log's usage text", async () => {
    const file = path.join(h.dir, "plain.txt");
    await fs.writeFile(file, "not an archive\n");
    for (const tool of ["log_show", "log_summary"]) {
      const e = await h.error(tool, { archive: file });
      assert.match(e, /is not a \.logarchive folder/, tool);
      assert.ok(e.length < 300, `${tool}: ${e}`);
    }
    assert.ok(!h.calls("log").some((a) => a.includes(file)), "the file reached log");
  });
});

describe("device streams echo a predicate log_show accepts", () => {
  const filters = {
    process: "ExampleApp",
    pid: 100,
    library: "CoreFoundation",
    message_contains: "x",
    message_type: ["error" as const],
    exclude: { process: ["A"], library: ["B"], message_contains: ["C"] },
  };

  it("idevicesyslog: the same text buildPredicate gives", async () => {
    const r = await h.json("log_stream", { device: DEVICE_UDID, seconds: 1, ...filters });
    assert.equal(r.predicate, buildPredicate(filters));
    assert.doesNotMatch(str(r, "predicate"), /type IN|message CONTAINS|library ==/);
  });

  it("an empty string in an exclude list excludes nothing, as in log", async () => {
    const r = await h.json("log_stream", { device: DEVICE_UDID, seconds: 1, exclude: { message_contains: [""], process: [""] } });
    assert.ok(num(r, "returned") > 0);
  });

  it("predicate is refused on the device with a note for both backends", async () => {
    const e = await h.error("log_stream", { device: DEVICE_UDID, seconds: 1, predicate: 'process == "x"' });
    assert.match(e, /`predicate` works on neither device backend/);
    assert.equal(h.alivePids().length, 0);
  });
});

describe("pymobiledevice3 device stream", () => {
  let p: Harness;
  before(async () => {
    p = await startHarness({ pmd3: true });
  });
  after(async () => p.close());

  it("echoes buildPredicate's text, including subsystem/category/thread", async () => {
    const f = { process: "ExampleApp", subsystem: "com.example.app", category: "network", thread_id: 4242, message_type: ["error" as const] };
    const r = await p.json("log_stream", { device: DEVICE_UDID, seconds: 1, detail: true, ...f });
    assert.equal(r.predicate, buildPredicate(f));
    assert.deepEqual(messages(r), ["network request failed\nsecond line"]);
  });

  it("predicate is refused with the same note", async () => {
    const e = await p.error("log_stream", { device: DEVICE_UDID, seconds: 1, predicate: 'process == "x"' });
    assert.match(e, /\(via pymobiledevice3\) has no predicate/);
    assert.match(e, /`predicate` works on neither device backend/);
  });
});

describe("simulators", () => {
  it("matches a UDID given in lowercase", async () => {
    const r = await h.json("log_show", { simulator: SIM_BOOTED.toLowerCase() });
    assert.equal(r.source, `simulator ${SIM_BOOTED}`);
  });

  it("asks for the UDID when a name matches several simulators and none is booted", async () => {
    const e = await h.error("log_show", { simulator: "Dup Phone" });
    assert.match(e, /Several simulators are named Dup Phone and none is booted/);
    assert.ok(e.includes(`${SIM_DUP_OLD} (iOS 27.0, Shutdown)`), e);
    assert.ok(e.includes(`${SIM_DUP_NEW} (iOS 27.2, Shutdown)`), e);
  });

  it("refuses an empty simulator instead of reading this Mac's log", async () => {
    const e = await h.error("log_show", { simulator: "" });
    assert.match(e, /simulator must not be empty/);
  });

  it("list_devices: runtime as in error messages, no constant `available`", async () => {
    const r = await h.json("list_devices", { booted_simulators_only: false });
    const sims = objs(r, "simulators");
    assert.deepEqual(
      sims.map((s) => [s.udid, s.runtime, "available" in s]),
      [
        [SIM_DUP_OLD, "iOS 27.0", false],
        [SIM_BOOTED, "iOS 27.2", false],
        [SIM_DUP_NEW, "iOS 27.2", false],
      ],
    );
  });
});

describe("empty device", () => {
  it("is a validation error, not this Mac", async () => {
    for (const [tool, args] of [
      ["log_stream", { device: "", process: "kernel", seconds: 1 }],
      ["log_stream_start", { device: "" }],
      ["log_wait", { device: "", message_contains: "x", timeout_seconds: 1 }],
      ["list_device_crash_reports", { device: "" }],
      ["read_device_crash_report", { device: "", path: TEXT_REPORT }],
      ["read_device_crash_report", { device: DEVICE_NAME, path: "" }],
    ] as const) {
      const e = await h.error(tool, args);
      assert.match(e, /must not be empty/, tool);
    }
    assert.equal(h.alivePids().length, 0);
  });
});

describe("tool descriptions", () => {
  it("explain list_devices' state and say paired", async () => {
    const { tools } = await h.client.listTools();
    const desc = (n: string) => tools.find((t) => t.name === n)?.description ?? "";
    assert.match(desc("list_devices"), /'disconnected' only means idle/);
    assert.match(desc("list_device_crash_reports"), /paired iPhone\/iPad/);
    const stream = tools.find((t) => t.name === "log_stream")?.inputSchema.properties?.device;
    assert.ok(isRecord(stream) && typeof stream.description === "string" && /paired iPhone\/iPad/.test(stream.description));
  });
});

describe("no-entries hints", () => {
  it("suggests kernel for Kernel on this Mac", async () => {
    const hint = await noEntriesHint({ process: "Kernel" }, { level: "default", source: "mac", range: "" });
    assert.match(hint, /Running with similar names: kernel\b/);
  });

  it("says nothing about running processes for other sources", async () => {
    for (const source of ["simulator", "device", "archive"] as const) {
      const hint = await noEntriesHint({ process: "Kernel" }, { level: "default", source, range: "" });
      assert.match(hint, /must match the process name exactly/);
      assert.doesNotMatch(hint, /[Rr]unning/, source);
    }
  });
});

describe("device crash reports", () => {
  it("lists a tailspin as a trace", async () => {
    const r = await h.json("list_device_crash_reports", { device: DEVICE_NAME });
    const kinds = Object.fromEntries(objs(r, "reports").map((x) => [x.path, x.kind]));
    assert.deepEqual(kinds, { [TEXT_REPORT]: "crash", [BINARY_REPORT]: "crash", [TRACE]: "trace" });
  });

  it("refuses a tailspin without copying it, and binary content after copying", async () => {
    const before = (await copies()).length;
    const t = await h.error("read_device_crash_report", { device: DEVICE_NAME, path: TRACE });
    assert.match(t, /binary traces for Instruments or spindump/);
    assert.equal((await copies()).length, before, "the tailspin was copied");
    const b = await h.error("read_device_crash_report", { device: DEVICE_NAME, path: BINARY_REPORT });
    assert.match(b, /is a binary file; it can't be read as text/);
    assert.ok(b.length < 300);
    // The verdict is kept: asking again doesn't copy it again.
    await h.error("read_device_crash_report", { device: DEVICE_NAME, path: BINARY_REPORT });
    assert.equal((await copies()).filter((c) => c === BINARY_REPORT).length, 1);
  });

  it("copies a report once while paging through it", async () => {
    const first = await h.call("read_device_crash_report", { device: DEVICE_NAME, path: TEXT_REPORT, format: "raw", max_chars: 1000 });
    assert.equal(first.isError, false, first.text);
    assert.match(first.text, /next offset 1000/);
    const second = await h.call("read_device_crash_report", { device: DEVICE_NAME, path: TEXT_REPORT, format: "raw", offset: 1000, max_chars: 1000 });
    assert.equal(second.isError, false, second.text);
    assert.match(second.text, /Synthetic report line/);
    assert.equal((await copies()).filter((c) => c === TEXT_REPORT).length, 1);
  });

  it("sends a Watch to its iPhone instead of a bare devicectl error", async () => {
    for (const [tool, args] of [
      ["list_device_crash_reports", { device: WATCH_NAME }],
      ["read_device_crash_report", { device: WATCH_NAME, path: TEXT_REPORT }],
    ] as const) {
      const e = await h.error(tool, args);
      assert.match(e, /is an Apple Watch\. Its crash reports are synced to the paired iPhone.*ProxiedDevice-\*\//, tool);
    }
  });
});
