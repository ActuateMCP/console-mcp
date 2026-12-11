/**
 * Unit tests for crash-report handling: formatIps, symbolication helpers, parseCrashReport and the time helpers.
 * Importing a tools module registers its tools on the shared server object; that is harmless (nothing connects it).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { formatIps } from "../src/core/ips.js";
import { parseAtosLine, symbolicateIps } from "../src/core/symbolicate.js";
import { logTime, parseCrashReport, parseTime } from "../src/tools/crashcontext.js";
import { parseLogTime } from "../src/tools/summary.js";
import { FIXTURES } from "./helpers/server.js";

const fixture = (name: string) => readFileSync(path.join(FIXTURES, "reports", name), "utf8");
const IPS = fixture("ExampleApp-2026-01-15-100005.ips");

describe("formatIps", () => {
  it("formats a synthetic crash (bug_type 309) like Console.app", () => {
    const r = formatIps(IPS);
    assert.equal(r.format, "readable");
    assert.equal(r.bugType, "309");
    assert.equal(r.note, undefined);
    const t = r.text;
    for (const want of [
      "Process:               ExampleApp [4242]",
      "Path:                  /Applications/ExampleApp.app/Contents/MacOS/ExampleApp",
      "Identifier:            com.example.ExampleApp",
      "Version:               1.0 (12)",
      "Code Type:             ARM-64 (Native)",
      "Parent Process:        ExampleLauncher [1]",
      "Date/Time:             2026-01-15 10:00:05.5000 -0500",
      "OS Version:            macOS 26.0 (25A100)",
      "Crashed Thread:        0  Dispatch queue: com.apple.main-thread",
      "Exception Type:        EXC_BAD_ACCESS (SIGSEGV)",
      "Exception Subtype:     KERN_INVALID_ADDRESS at 0x0000000000000000",
      "Termination Reason:    Namespace SIGNAL, Code 11 Segmentation fault: 11",
      "Terminating Process:   exc handler [4242]",
      "VM Region Info: 0 is not in any region.",
      "Thread 0 Crashed:: Dispatch queue: com.apple.main-thread",
      "Thread 1:: worker",
      "Thread 0 crashed with ARM Thread State (64-bit):",
      "Binary Images:",
      "ReadOnly portion of Libraries: Total=1.0M",
    ]) {
      assert.ok(t.includes(want), `missing ${JSON.stringify(want)} in:\n${t}`);
    }
    // Frame 0: image base 0x100000000 + 1234, with symbol and source location.
    assert.match(t, /^0 {3}ExampleApp {20}\t {7}0x1000004d2 -\[ExampleView crash\] \+ 12 \(ExampleView\.m:42\)$/m);
    // A register above 2^53 stays exact (lossless JSON).
    assert.ok(t.includes("x1: 0xffffffffffffffff"), "64-bit register lost precision");
    assert.ok(t.includes("esr: 0x92000046 (Data Abort) byte read Translation fault"));
    // Binary images are listed by load address with UUID and path.
    assert.match(t, /0x100000000 - +0x100003fff com\.example\.ExampleApp \(1\.0 \(12\)\) <11111111-2222-3333-4444-555555555555> \/Applications/);
    assert.ok(t.indexOf("ExampleApp (1.0") < t.indexOf("dyld (*)"));
  });

  it("pretty-prints a JSON report that has no readable layout, keeping big integers", () => {
    const r = formatIps(fixture("Stackshot-2026-01-15-090000.ips"));
    assert.equal(r.format, "raw");
    assert.equal(r.bugType, "288");
    assert.match(r.note ?? "", /No readable layout exists for bug_type 288/);
    assert.ok(r.text.includes('"reason": "example stackshot"'));
    assert.ok(r.text.includes('"big": 12345678901234567891'));
  });

  it("returns text reports unchanged", () => {
    const crash = fixture("ExampleApp-2026-01-15-120000.crash");
    const r = formatIps(crash);
    assert.equal(r.format, "raw");
    assert.equal(r.text, crash);
    assert.match(r.note ?? "", /Not a JSON \.ips report/);
  });

  it("never throws on garbage", () => {
    for (const g of ["", "\n", "garbage", "{", "{}\n{", '{"bug_type":"309"}\n{"threads":5}', "﻿{\"bug_type\":1}\n", "{\"x\":1}\n{}"]) {
      const r = formatIps(g);
      assert.equal(typeof r.text, "string");
      assert.ok(r.format === "raw" || r.format === "readable");
    }
  });

  it("handles a header with no body, and a body that isn't one JSON document", () => {
    const noBody = formatIps('{"bug_type":"309","name":"ExampleApp"}\n');
    assert.equal(noBody.format, "raw");
    assert.match(noBody.note ?? "", /has a header but no body/);
    const lines = formatIps('{"bug_type":"211","name":"ExampleApp"}\n{"a":1}\n{"b":2}\n');
    assert.equal(lines.format, "raw");
    assert.match(lines.note ?? "", /not a single valid JSON document/);
    assert.ok(lines.text.startsWith("Name:                  ExampleApp\nBug Type:              211"));
  });

  it("treats a JSON header with a text body as readable", () => {
    const r = formatIps('{"bug_type":"109","name":"WatchApp"}\nProcess: WatchApp [1]\n');
    assert.equal(r.format, "readable");
    assert.ok(r.text.includes("Process: WatchApp [1]"));
  });
});

describe("parseAtosLine", () => {
  it("reads symbol with file:line", () => {
    assert.deepEqual(parseAtosLine("main (in ExampleApp) (main.m:10)", "ExampleApp"), { symbol: "main", file: "main.m", line: 10 });
  });
  it("reads symbol + offset", () => {
    assert.deepEqual(parseAtosLine("walk (in ExampleApp) + 148", "ExampleApp"), { symbol: "walk", offset: 148n });
  });
  it("keeps symbols that contain parentheses and spaces", () => {
    assert.deepEqual(parseAtosLine("-[ExampleView draw:(int) x] (in ExampleApp) (ExampleView.m:42)", "ExampleApp"), {
      symbol: "-[ExampleView draw:(int) x]",
      file: "ExampleView.m",
      line: 42,
    });
    assert.deepEqual(parseAtosLine("closure #1 in Foo.bar() (in ExampleApp) + 8", "ExampleApp"), { symbol: "closure #1 in Foo.bar()", offset: 8n });
  });
  it("falls back when the binary name differs", () => {
    assert.deepEqual(parseAtosLine("main (in OtherBinary) (main.m:3)", "ExampleApp"), { symbol: "main", file: "main.m", line: 3 });
  });
  it("returns undefined for unresolved or empty lines", () => {
    assert.equal(parseAtosLine("0x100001234 (in ExampleApp)", "ExampleApp"), undefined);
    assert.equal(parseAtosLine("0x100001234", "ExampleApp"), undefined);
    assert.equal(parseAtosLine("", "ExampleApp"), undefined);
    assert.equal(parseAtosLine("no marker here", "ExampleApp"), undefined);
  });
  it("returns just the symbol when the rest is not understood", () => {
    assert.deepEqual(parseAtosLine("main (in ExampleApp) something", "ExampleApp"), { symbol: "main" });
  });
});

describe("symbolicateIps", () => {
  it("returns non-.ips input unchanged without running anything", async () => {
    for (const raw of ["", "plain text", "Process: x\nDate/Time: y\n", '{"bug_type":"309"}\nnot json', '{"bug_type":"309"}\n{"no":"threads"}']) {
      assert.deepEqual(await symbolicateIps(raw, { spotlight: false }), { text: raw, images: [] });
    }
  });

  it("reports images that need no work as not_needed", async () => {
    const r = await symbolicateIps(IPS, { spotlight: false });
    assert.equal(r.text, IPS);
    assert.deepEqual(
      r.images.map((i) => [i.name, i.status]),
      [
        ["ExampleApp", "not_needed"],
        ["dyld", "not_needed"],
        ["libsystem_kernel.dylib", "not_needed"],
      ],
    );
  });

  it("reports a missing dSYM, and a missing dsym_paths folder, without changing the report", async () => {
    // Frame 0 loses its symbol, so the app image needs a dSYM.
    const raw = IPS.replace('"symbol":"-[ExampleView crash]","symbolLocation":12,', "");
    const r = await symbolicateIps(raw, { spotlight: false, dsymPaths: ["/nonexistent/console-mcp-test/Example.dSYM"] });
    assert.equal(r.text, raw);
    const app = r.images.find((i) => i.name === "ExampleApp");
    assert.equal(app?.status, "no_dsym");
    assert.equal(app?.frames, 1);
    assert.match(app?.error ?? "", /dSYM path not found: \/nonexistent\/console-mcp-test\/Example\.dSYM/);
  });

  it("says an image without a UUID can't be matched", async () => {
    const raw = IPS.replace('"symbol":"-[ExampleView crash]","symbolLocation":12,', "").replace(
      '"uuid":"11111111-2222-3333-4444-555555555555",',
      "",
    );
    const r = await symbolicateIps(raw, { spotlight: false });
    const app = r.images.find((i) => i.name === "ExampleApp");
    assert.equal(app?.status, "no_dsym");
    assert.match(app?.error ?? "", /no UUID/);
  });
});

describe("parseCrashReport", () => {
  it("reads a JSON .ips crash", () => {
    const c = parseCrashReport(IPS);
    assert.equal(c.process, "ExampleApp");
    assert.equal(c.pid, 4242);
    assert.equal(c.time_text, "2026-01-15 10:00:05.5000 -0500");
    assert.equal(c.time_ms, Date.UTC(2026, 0, 15, 15, 0, 5, 500));
    assert.equal(c.offset_min, -300);
    assert.equal(c.launched, "2026-01-15 09:59:57.0000 -0500");
    assert.equal(c.path, "/Applications/ExampleApp.app/Contents/MacOS/ExampleApp");
    assert.equal(c.bug_type, "309");
    assert.equal(c.exception_type, "EXC_BAD_ACCESS (SIGSEGV)");
    assert.equal(c.exception_subtype, "KERN_INVALID_ADDRESS at 0x0000000000000000");
    assert.equal(c.termination_reason, "Namespace SIGNAL, Code 11 Segmentation fault: 11");
    assert.equal(c.crashed_thread, "Thread 0 Crashed: Dispatch queue: com.apple.main-thread");
    assert.equal(c.crashed_thread_top_frames.length, 3);
    assert.match(c.crashed_thread_top_frames[0], /^0 ExampleApp 0x1000004d2 -\[ExampleView crash\] \+ 12 \(ExampleView\.m:42\)$/);
    assert.equal(c.simulator_udid, undefined);
  });

  it("reads a text .crash from a simulator", () => {
    const c = parseCrashReport(fixture("ExampleApp-2026-01-15-120000.crash"));
    assert.equal(c.process, "ExampleApp");
    assert.equal(c.pid, 4244);
    assert.equal(c.time_ms, Date.UTC(2026, 0, 15, 17, 0, 0));
    assert.equal(c.exception_type, "EXC_CRASH (SIGABRT)");
    assert.equal(c.simulator_udid, "11111111-1111-1111-1111-111111111111");
    assert.equal(c.crashed_thread, "Thread 0 Crashed: Dispatch queue: com.apple.main-thread");
    assert.deepEqual(c.crashed_thread_top_frames, ["0 ExampleApp 0x100001234 main + 12", "1 dyld 0x180001000 start + 2000"]);
  });

  it("reads a .diag resource report (Command/PID, Event, End time)", () => {
    const c = parseCrashReport(fixture("ExampleApp_2026-01-15-110000.diag"));
    assert.equal(c.process, "ExampleApp");
    assert.equal(c.pid, 4243);
    assert.equal(c.event, "disk writes");
    assert.equal(c.end_time, "2026-01-15 11:02:00.000 -0500");
    assert.deepEqual(c.crashed_thread_top_frames, []);
  });

  it("reads a JSON header with a text body", () => {
    const c = parseCrashReport(readFileSync(path.join(FIXTURES, "device-reports", "ProxiedDevice-ExampleWatch", "WatchApp-2026-01-14-090000.ips"), "utf8"));
    assert.equal(c.process, "WatchApp");
    assert.equal(c.pid, 321);
    assert.equal(c.bug_type, "109");
  });

  it("falls back to the header's timestamp and name", () => {
    const c = parseCrashReport('{"bug_type":"211","name":"ExampleApp","timestamp":"2026-01-15 10:00:00.00 +0100"}\n{"a":1}\n{"b":2}\n');
    assert.equal(c.process, "ExampleApp");
    assert.equal(c.offset_min, 60);
    assert.equal(c.time_ms, Date.UTC(2026, 0, 15, 9, 0, 0));
  });

  it("throws without a usable crash time", () => {
    assert.throws(() => parseCrashReport("garbage"), /no crash time/);
    assert.throws(() => parseCrashReport("Date/Time:   yesterday-ish\n"), /Can't read the report's crash time "yesterday-ish"/);
  });
});

describe("time helpers", () => {
  it("parseTime reads report and log formats", () => {
    assert.deepEqual(parseTime("2026-01-15 10:00:05.5000 -0500"), { ms: Date.UTC(2026, 0, 15, 15, 0, 5, 500), offset_min: -300 });
    assert.deepEqual(parseTime("2026-01-15 10:00:05.500000-0500"), { ms: Date.UTC(2026, 0, 15, 15, 0, 5, 500), offset_min: -300 });
    assert.deepEqual(parseTime("2026-01-15T10:00:05+05:30"), { ms: Date.UTC(2026, 0, 15, 4, 30, 5), offset_min: 330 });
    assert.deepEqual(parseTime("2026-01-15 10:00:05Z"), { ms: Date.UTC(2026, 0, 15, 10, 0, 5), offset_min: 0 });
    assert.equal(parseTime("2026-01-15 10:00:05")?.ms, new Date(2026, 0, 15, 10, 0, 5).getTime());
    assert.equal(parseTime("2026-01-15"), undefined);
    assert.equal(parseTime("soon"), undefined);
  });

  it("logTime writes whole seconds with the given offset", () => {
    const ms = Date.UTC(2026, 0, 15, 15, 0, 5, 900);
    assert.equal(logTime(ms, -300), "2026-01-15 10:00:05-0500");
    assert.equal(logTime(ms, 330), "2026-01-15 20:30:05+0530");
    assert.equal(logTime(ms, 0), "2026-01-15 15:00:05+0000");
  });

  it("parseLogTime reads log's ndjson timestamps", () => {
    assert.equal(parseLogTime("2026-01-15 10:00:05.123456-0500"), Date.UTC(2026, 0, 15, 15, 0, 5, 123));
    assert.equal(parseLogTime("2026-01-15 10:00:05+0100"), Date.UTC(2026, 0, 15, 9, 0, 5));
    assert.equal(parseLogTime("2026-01-15 10:00:05.1"), undefined);
  });
});
