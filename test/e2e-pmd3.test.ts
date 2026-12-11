/**
 * Device logs through pymobiledevice3 (a fake one), end to end over MCP, plus unit tests of its
 * line parser, time conversion and error cleanup.
 */
import assert from "node:assert/strict";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { DEVICE_NAME, DEVICE_UDID, WATCH_NAME } from "./helpers/constants.js";
import { messages, num, obj, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";
import { parsePmd3Line, pmd3Failure, pmd3Time } from "../src/core/pmd3.js";
import { explainLogFailure } from "../src/core/run.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const LOG_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}[+-]\d{4}$/;
const VIA = "pymobiledevice3 via Xcode's connection";

describe("pymobiledevice3 line parsing", () => {
  const line = (o: Record<string, unknown>) =>
    JSON.stringify({
      pid: 7,
      thread_id: 9,
      timestamp: "2026-01-15T10:00:01.5",
      level: "ERROR",
      image_name: "/usr/lib/libExample.dylib",
      image_uuid: "U1",
      process_image_uuid: "U2",
      filename: "/usr/libexec/exampled",
      message: "boom",
      label: { subsystem: "com.example", category: "core" },
      ...o,
    });

  it("maps fields onto log_show's entry shape", () => {
    const e = parsePmd3Line(line({}), false, 2000);
    assert.ok(e);
    assert.equal(e.process, "exampled");
    assert.equal(e.pid, 7);
    assert.equal(e.type, "Error");
    assert.equal(e.subsystem, "com.example");
    assert.equal(e.category, "core");
    assert.equal(e.sender, "libExample.dylib");
    assert.equal(e.message, "boom");
    assert.equal(e.details, undefined);
    assert.match(e.time, /^2026-01-15 10:00:01\.500000[+-]\d{4}$/);
  });

  it("adds details only when asked", () => {
    const e = parsePmd3Line(line({}), true, 2000);
    assert.deepEqual(e?.details, {
      thread_id: 9,
      process_path: "/usr/libexec/exampled",
      process_uuid: "U2",
      sender_path: "/usr/lib/libExample.dylib",
      sender_uuid: "U1",
    });
  });

  it("maps levels, with unknown ones as Default", () => {
    const type = (level: unknown) => parsePmd3Line(line({ level }), false, 2000)?.type;
    assert.equal(type("NOTICE"), "Default");
    assert.equal(type("INFO"), "Info");
    assert.equal(type("DEBUG"), "Debug");
    assert.equal(type("FAULT"), "Fault");
    assert.equal(type("USER_ACTION"), "Default");
    assert.equal(type(42), "Default");
  });

  it("leaves out a missing label, cuts long messages, and skips lines that aren't entries", () => {
    const e = parsePmd3Line(line({ label: null, message: "x".repeat(50) }), false, 10);
    assert.equal(e?.subsystem, undefined);
    assert.equal(e?.category, undefined);
    assert.equal(e?.message, "x".repeat(10) + "…[truncated]");
    assert.equal(parsePmd3Line("a banner", false, 10), null);
    assert.equal(parsePmd3Line("{not json", false, 10), null);
    assert.equal(parsePmd3Line(line({ filename: undefined }), false, 10), null);
    assert.equal(parsePmd3Line(line({ timestamp: "yesterday" }), false, 10), null);
  });

  it("gives times this Mac's offset at that moment", () => {
    const t = pmd3Time("2026-07-01T12:00:00");
    const local = new Date(2026, 6, 1, 12);
    const off = -local.getTimezoneOffset();
    const p2 = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
    assert.equal(t, `2026-07-01 12:00:00.000000${off < 0 ? "-" : "+"}${p2(off / 60)}${p2(off % 60)}`);
    assert.equal(pmd3Time("2026-07-01 12:00:00"), undefined);
  });

  it("keeps only the error text from pymobiledevice3's stderr", () => {
    const stderr =
      "2026-01-15 10:00:00 some-host pymobiledevice3.__main__[12] ERROR Device not found: usbmux has no device matching udid X\n" +
      "2026-01-15 10:00:00 some-host pymobiledevice3.__main__[12] INFO Run again with -v for the full traceback\n";
    assert.equal(pmd3Failure(stderr), "Device not found: usbmux has no device matching udid X");
    assert.equal(explainLogFailure(stderr), "Device not found: usbmux has no device matching udid X");
    assert.equal(pmd3Failure('Traceback (most recent call last):\n  File "x", line 1\nValueError: bad value\n'), "ValueError: bad value");
    assert.equal(explainLogFailure("Traceback (most recent call last):\nKeyError: 'x'"), "KeyError: 'x'");
  });
});

let h: Harness;
before(async () => {
  h = await startHarness({ pmd3: true });
});
after(async () => {
  await h.close();
});

describe("device logs through pymobiledevice3", () => {
  it("log_stream uses Xcode's connection and returns structured entries", async () => {
    const r = await h.json("log_stream", { device: DEVICE_NAME, seconds: 1, collapse: "none" });
    assert.equal(r.source, `device ${DEVICE_NAME} (${DEVICE_UDID}, ${VIA})`);
    const m = messages(r);
    // Default level: no Info/Debug, and a USER_ACTION entry counts as Default.
    assert.deepEqual(m.slice(0, 4), ["app launched", "network request failed\nsecond line", "daemon fault", "button tapped"]);
    assert.ok(!m.includes("cache warmed") && !m.includes("frame drawn"));
    const [first, second] = objs(r, "entries");
    assert.equal(first.process, "ExampleApp");
    assert.equal(first.subsystem, "com.example.app");
    assert.equal(first.category, "lifecycle");
    assert.equal(second.type, "Error");
    assert.equal(second.sender, "CFNetwork");
    assert.match(str(first, "time"), LOG_TIME);
    assert.deepEqual(h.calls("pymobiledevice3").at(-1), ["syslog", "live", "--format", "json", "--no-debug", "--no-info", "--udid", DEVICE_UDID, "--native"]);
    assert.equal(h.calls("idevicesyslog").length, 0);
  });

  it("filters on subsystem, category and exclude, which idevicesyslog can't", async () => {
    const r = await h.json("log_stream", { device: DEVICE_UDID, seconds: 1, level: "debug", subsystem: "com.example.app", exclude: { category: ["heartbeat", "network"] } });
    assert.equal(r.predicate, 'subsystem == "com.example.app" AND NOT category == "heartbeat" AND NOT category == "network"');
    assert.deepEqual(messages(r), ["app launched", "cache warmed", "frame drawn"]);
    assert.deepEqual(h.calls("pymobiledevice3").at(-1)?.slice(4, 6), ["--udid", DEVICE_UDID]);
    const info = await h.json("log_stream", { device: DEVICE_UDID, seconds: 1, level: "info", category: "cache" });
    assert.deepEqual(messages(info), ["cache warmed"]);
    assert.deepEqual(h.calls("pymobiledevice3").at(-1)?.slice(4, 5), ["--no-debug"]);
  });

  it("gives details, and thread_id with them", async () => {
    const r = await h.json("log_stream", { device: DEVICE_UDID, seconds: 1, detail: true, max_entries: 1 });
    const d = obj(objs(r, "entries")[0], "details");
    assert.equal(d.thread_id, 4242);
    assert.match(str(d, "process_path"), /ExampleApp$/);
    const t = await h.json("log_stream", { device: DEVICE_UDID, seconds: 1, detail: true, thread_id: 4242, max_entries: 2 });
    assert.equal(num(t, "returned"), 2);
    assert.match(await h.error("log_stream", { device: DEVICE_UDID, seconds: 1, thread_id: 4242 }), /needs `detail: true`/);
  });

  it("refuses what it can't do", async () => {
    for (const [args, what] of [
      [{ predicate: "x" }, "predicate"],
      [{ activity_id: 1 }, "activity_id"],
      [{ signposts: true }, "signposts"],
    ] as const) {
      const e = await h.error("log_stream", { device: DEVICE_UDID, seconds: 1, ...args });
      assert.match(e, new RegExp(`via pymobiledevice3\\) has no ${what}`), what);
    }
    assert.match(await h.error("log_stream", { device: WATCH_NAME, seconds: 1 }), /is an Apple Watch/);
    assert.equal(h.alivePids().length, 0);
  });

  it("reports pymobiledevice3's own error, without its log prefix", async () => {
    // A UDID devicectl doesn't know is still tried, through usbmuxd.
    const e = await h.error("log_stream", { device: "ABCDEF01-0000000000000000", seconds: 1 });
    assert.match(e, /Device not found: usbmux has no device matching udid ABCDEF01-0000000000000000/);
    assert.doesNotMatch(e, /test-host|pymobiledevice3\.__main__|Run again/);
    const s = await h.error("log_stream_start", { device: "ABCDEF01-0000000000000000" });
    assert.match(s, /Device not found/);
    assert.doesNotMatch(s, /test-host/);
  });

  it("recording session with log_wait on subsystem", async () => {
    const started = await h.json("log_stream_start", { device: DEVICE_NAME, subsystem: "com.example.app" });
    const id = str(started, "session_id");
    assert.equal(started.source, `device ${DEVICE_NAME} (${DEVICE_UDID}, ${VIA})`);
    const w = await h.json("log_wait", { session_id: id, category: "heartbeat", timeout_seconds: 5 });
    assert.equal(w.matched, true);
    assert.match(messages(w, "matches")[0], /^device heartbeat/);
    await sleep(300);
    const stopped = await h.json("log_stream_stop", { session_id: id, collapse: "none" });
    assert.equal(stopped.running, false);
    assert.ok(!messages(stopped).includes("daemon fault"), "the session's subsystem filter was not applied");
  });

  it("log_wait streams the device on demand", async () => {
    const r = await h.json("log_wait", { device: DEVICE_UDID, subsystem: "com.example.app", message_contains: "heartbeat 2", timeout_seconds: 10 });
    assert.equal(r.matched, true);
    assert.deepEqual(messages(r, "matches"), ["device heartbeat 2"]);
  });

  it("log_collect pulls an archive with syslog collect", async () => {
    const out = path.join(h.dir, "pmd3.logarchive");
    const r = await h.json("log_collect", { device: DEVICE_NAME, output: out, last: "1h" }, 60_000);
    assert.equal(r.via, "pymobiledevice3 syslog collect (via Xcode's connection)");
    assert.ok(existsSync(path.join(out, "Info.plist")));
    const args = h.calls("pymobiledevice3").at(-1) ?? [];
    assert.deepEqual(args.slice(0, 5), ["syslog", "collect", "--udid", DEVICE_UDID, "--native"]);
    assert.equal(args[5], "--start-time");
    assert.ok(Math.abs(Date.now() / 1000 - 3600 - Number(args[6])) < 120);
    assert.equal(args[7], out);
  });

  it("log_collect never removes an existing output", async () => {
    const out = path.join(h.dir, "existing.logarchive");
    await fs.mkdir(out);
    await fs.writeFile(path.join(out, "keep.txt"), "mine");
    assert.match(await h.error("log_collect", { device: DEVICE_NAME, output: out }), /already exists/);
    assert.equal(await fs.readFile(path.join(out, "keep.txt"), "utf8"), "mine");
    const gone = path.join(h.dir, "failed.logarchive");
    assert.match(await h.error("log_collect", { device: "ABCDEF01-0000000000000000", output: gone }), /Device not found/);
    assert.equal(existsSync(gone), false);
  });
});

describe("choosing the device backend", () => {
  it("CONSOLE_MCP_PMD3 must be absolute or off", async () => {
    const prev = process.env.CONSOLE_MCP_PMD3;
    const { findPmd3 } = await import("../src/core/pmd3.js");
    try {
      process.env.CONSOLE_MCP_PMD3 = "off";
      assert.equal(await findPmd3(), undefined);
      process.env.CONSOLE_MCP_PMD3 = "bin/pymobiledevice3";
      await assert.rejects(findPmd3(), /must be an absolute path or "off"/);
      process.env.CONSOLE_MCP_PMD3 = "/nonexistent/pymobiledevice3";
      await assert.rejects(findPmd3(), /not an executable file/);
    } finally {
      if (prev === undefined) delete process.env.CONSOLE_MCP_PMD3;
      else process.env.CONSOLE_MCP_PMD3 = prev;
    }
  });
});

describe("archives that aren't there", () => {
  it("log_show and log_summary refuse a missing archive instead of finding nothing", async () => {
    const missing = path.join(h.dir, "missing.logarchive");
    for (const tool of ["log_show", "log_summary"]) {
      assert.match(await h.error(tool, { archive: missing }), /No \.logarchive at .*missing\.logarchive/, tool);
      assert.match(await h.error(tool, { archive: "relative.logarchive" }), /archive must be an absolute path/, tool);
    }
  });

  it("log_collect through pymobiledevice3 leaves out the whole-store note", async () => {
    const r = await h.json("log_collect", { device: DEVICE_NAME, output: path.join(h.dir, "note.logarchive"), last: "1h" }, 60_000);
    assert.equal("note" in r, false);
  });
});
