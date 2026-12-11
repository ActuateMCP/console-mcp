/**
 * End-to-end tests over MCP for devices and simulators, against a fake `xcrun` (devicectl, simctl)
 * and fake libimobiledevice tools (idevicesyslog, idevice_id).
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { BOOTED_SIM, DEVICE_NAME, DEVICE_UDID, SHUTDOWN_SIM, WATCH_NAME, WATCH_UDID } from "./helpers/constants.js";
import { messages, num, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";
import { localStamp } from "../src/core/time.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

describe("list_devices", () => {
  it("lists physical devices (not simulated ones) and booted simulators", async () => {
    const r = await h.json("list_devices", {});
    assert.deepEqual(objs(r, "devices"), [
      {
        name: DEVICE_NAME,
        udid: DEVICE_UDID,
        kind: "physical",
        platform: "iOS",
        model: "iPhone00,0",
        os_version: "26.0",
        state: "connected",
        transport: "wired",
        paired: true,
      },
      { name: WATCH_NAME, udid: WATCH_UDID, kind: "physical", platform: "watchOS", model: "Watch0,0", os_version: "26.0", state: "unavailable", paired: true },
    ]);
    assert.deepEqual(objs(r, "simulators"), [{ udid: BOOTED_SIM, name: "Test Sim", state: "Booted", runtime: "iOS 26.0" }]);
    assert.equal(num(r, "simulators_total"), 2, "unavailable simulators are not counted");
    assert.equal(r.errors, undefined);
    const devicectl = h.calls("xcrun").find((a) => a[0] === "devicectl");
    assert.ok(devicectl?.includes("--json-output"));
  });

  it("all simulators, or none", async () => {
    const all = await h.json("list_devices", { booted_simulators_only: false });
    assert.deepEqual(objs(all, "simulators").map((s) => s.udid), [BOOTED_SIM, SHUTDOWN_SIM]);
    const none = await h.json("list_devices", { include_simulators: false });
    assert.equal(none.simulators, undefined);
    assert.equal(none.simulators_total, undefined);
  });
});

describe("device crash reports", () => {
  it("lists files (not folders), newest first, by name with a curly apostrophe or by UDID", async () => {
    const r = await h.json("list_device_crash_reports", { device: "Tester's iPhone" });
    assert.equal(num(r, "total"), 2);
    assert.deepEqual(objs(r, "reports"), [
      { path: "ExampleApp-2026-01-15-100005.ips", kind: "crash", size: 4000, modified: localStamp(Date.parse("2026-01-15T15:00:06Z")) },
      {
        path: "ProxiedDevice-ExampleWatch/WatchApp-2026-01-14-090000.ips",
        kind: "crash",
        size: 300,
        modified: localStamp(Date.parse("2026-01-14T14:00:00Z")),
      },
    ]);
    const byUdid = await h.json("list_device_crash_reports", { device: DEVICE_UDID, path_contains: "proxied" });
    assert.deepEqual(objs(byUdid, "reports").map((x) => x.path), ["ProxiedDevice-ExampleWatch/WatchApp-2026-01-14-090000.ips"]);
    const call = h.calls("xcrun").find((a) => a.slice(0, 4).join(" ") === "devicectl device info files");
    assert.ok(call);
    assert.deepEqual(call.slice(4, 8), ["--device", DEVICE_UDID, "--domain-type", "systemCrashLogs"]);
  });

  it("reads a report readable or raw", async () => {
    const r = await h.call("read_device_crash_report", { device: DEVICE_NAME, path: "ExampleApp-2026-01-15-100005.ips", symbolicate: false });
    assert.equal(r.isError, false, r.text);
    assert.ok(r.text.startsWith(`# ${DEVICE_NAME}: ExampleApp-2026-01-15-100005.ips (readable,`));
    assert.ok(r.text.includes("Process:               ExampleApp [4242]"));
    const raw = await h.call("read_device_crash_report", { device: DEVICE_UDID, path: "ProxiedDevice-ExampleWatch/WatchApp-2026-01-14-090000.ips", format: "raw" });
    assert.ok(raw.text.includes("Process:             WatchApp [321]"));
    const copy = h.calls("xcrun").find((a) => a.slice(0, 4).join(" ") === "devicectl device copy from");
    assert.ok(copy?.includes("--source"));
  });

  it("refuses a path the device didn't list", async () => {
    for (const p of ["../../etc/hosts", "/etc/hosts", "Retired", "ProxiedDevice-ExampleWatch/../ExampleApp-2026-01-15-100005.ips"]) {
      assert.match(await h.error("read_device_crash_report", { device: DEVICE_NAME, path: p }), /No crash log .* on /, p);
    }
    const copies = h.calls("xcrun").filter((a) => a.slice(0, 4).join(" ") === "devicectl device copy from");
    assert.ok(copies.every((a) => !a.some((x) => x.includes(".."))), "an unlisted path reached devicectl");
  });

  it("reports unknown devices and devicectl failures", async () => {
    assert.match(await h.error("list_device_crash_reports", { device: "Nobody's Phone" }), /No device named Nobody's Phone\. Devices: /);
    assert.match(await h.error("list_device_crash_reports", { device: WATCH_NAME }), /is an Apple Watch\. Its crash reports are synced to the paired iPhone/);
    await h.error("list_device_crash_reports", {});
    await h.error("read_device_crash_report", { device: DEVICE_NAME });
  });
});

describe("live device logs via idevicesyslog", () => {
  it("log_stream streams the device and filters client-side", async () => {
    const r = await h.json("log_stream", { device: "Tester's iPhone", seconds: 1, collapse: "none" });
    assert.equal(r.source, `device ${DEVICE_NAME} (${DEVICE_UDID}, USB)`);
    assert.equal(r.predicate, null);
    const m = messages(r);
    // Default level: no Info/Debug lines.
    assert.deepEqual(m.slice(0, 3), ["device hello", "device failed to load\n  second line of the error", "other fault"]);
    assert.ok(!m.includes("info detail") && !m.includes("debug noise"));
    assert.ok(m.some((x) => x.startsWith("device heartbeat")));
    const [hello] = objs(r, "entries");
    assert.equal(hello.process, "ExampleApp");
    assert.equal(hello.sender, "CoreFoundation");
    assert.equal(hello.pid, 100);
    assert.equal(hello.type, "Default");
    const args = h.calls("idevicesyslog").at(-1);
    assert.deepEqual(args, ["-u", DEVICE_UDID, "--no-colors", "-x"]);
  });

  it("applies process, message_type, library, exclude and level filters", async () => {
    const errs = await h.json("log_stream", { device: DEVICE_UDID, seconds: 1, process: "ExampleApp", message_type: ["error"] });
    assert.equal(errs.predicate, 'process == "ExampleApp" AND (messageType == error)');
    assert.deepEqual(messages(errs), ["device failed to load\n  second line of the error"]);

    const debug = await h.json("log_stream", { device: DEVICE_UDID, seconds: 1, level: "debug", library: "libsystem_info.dylib" });
    const [noise] = objs(debug, "entries");
    assert.equal(noise.process, "Example Helper (Beta)");
    assert.equal(noise.message, "debug noise");

    const ex = await h.json("log_stream", { device: DEVICE_UDID, seconds: 1, level: "info", exclude: { message_contains: ["heartbeat"], process: ["OtherDaemon"] } });
    assert.deepEqual(messages(ex), ["device hello", "device failed to load\n  second line of the error", "info detail"]);
  });

  it("stops at max_entries", async () => {
    const r = await h.json("log_stream", { device: DEVICE_UDID, seconds: 20, max_entries: 2 });
    assert.equal(r.stopped_early, true);
    assert.equal(num(r, "returned"), 2);
  });

  it("refuses filters a device stream can't apply", async () => {
    for (const [args, what] of [
      [{ subsystem: "com.example.app" }, "subsystem"],
      [{ category: "ui" }, "category"],
      [{ predicate: "x" }, "predicate"],
      [{ thread_id: 1 }, "thread_id"],
      [{ exclude: { subsystem: ["x"] } }, "exclude.subsystem/category"],
      [{ detail: true }, "detail"],
      [{ signposts: true }, "signposts"],
    ] as const) {
      const e = await h.error("log_stream", { device: DEVICE_UDID, seconds: 1, ...args });
      assert.match(e, new RegExp(`has no ${what.replace(/[./]/g, "\\$&")}`), what);
      assert.match(e, /Supported: process, pid, library/);
    }
    assert.match(await h.error("log_stream", { device: DEVICE_UDID, simulator: "booted" }), /either `device` or `simulator`/);
    assert.equal(h.alivePids().length, 0);
  });

  it("treats empty filter values as no filter, not as unsupported ones", async () => {
    const r = await h.json("log_stream", { device: DEVICE_UDID, seconds: 1, subsystem: "", exclude: { subsystem: [], category: [] } });
    assert.ok(num(r, "returned") > 0);
  });

  it("explains devices that can't be streamed", async () => {
    assert.match(await h.error("log_stream", { device: WATCH_NAME, seconds: 1 }), /is an Apple Watch\. Its live log can't be streamed/);
    assert.match(await h.error("log_stream", { device: "Nobody's Phone", seconds: 1 }), /No device named Nobody's Phone/);
  });

  it("recording session on a device, with log_wait", async () => {
    const started = await h.json("log_stream_start", { device: DEVICE_NAME, process: "ExampleApp" });
    const id = str(started, "session_id");
    assert.equal(started.source, `device ${DEVICE_NAME} (${DEVICE_UDID}, USB)`);
    assert.equal(started.predicate, 'process == "ExampleApp"');

    const w = await h.json("log_wait", { session_id: id, message_contains: "failed", timeout_seconds: 5 });
    assert.equal(w.matched, true);
    assert.deepEqual(messages(w, "context_before"), ["device hello"]);
    assert.match(
      await h.error("log_wait", { session_id: id, subsystem: "com.example.app" }),
      /records a device through idevicesyslog, whose entries have no subsystem/,
    );

    await sleep(300);
    const read = await h.json("log_stream_read", { session_id: id, collapse: "none" });
    assert.ok(messages(read).includes("device hello"));
    assert.ok(!messages(read).includes("other fault"), "the session's process filter was not applied");
    const stopped = await h.json("log_stream_stop", { session_id: id });
    assert.equal(stopped.running, false);
  });

  it("log_wait streams a device on demand", async () => {
    const r = await h.json("log_wait", { device: DEVICE_UDID, process: "ExampleApp", message_contains: "heartbeat 2", timeout_seconds: 10 });
    assert.equal(r.matched, true);
    assert.equal(r.predicate, 'process == "ExampleApp"');
    assert.deepEqual(messages(r, "matches"), ["device heartbeat 2"]);
    assert.ok(messages(r, "context_before").includes("device hello"));
  });

  it("log_collect pulls a device archive through idevicesyslog", async () => {
    const out = path.join(h.dir, "device.logarchive");
    const r = await h.json("log_collect", { device: DEVICE_NAME, output: out, last: "1h" }, 60_000);
    assert.equal(r.archive, out);
    assert.equal(r.via, "idevicesyslog archive");
    assert.equal(r.source, `device ${DEVICE_NAME} (${DEVICE_UDID})`);
    assert.ok(existsSync(path.join(out, "Info.plist")));
    const args = h.calls("idevicesyslog").at(-1) ?? [];
    assert.deepEqual(args.slice(0, 4), ["-u", DEVICE_UDID, "archive", "-"]);
    assert.equal(args[4], "--start-time");
    const start = Number(args[5]);
    assert.ok(Math.abs(Date.now() / 1000 - 3600 - start) < 120, `start-time ${start} is not about an hour ago`);
  });

  it("log_collect on a device reports problems", async () => {
    assert.match(await h.error("log_collect", { device: WATCH_NAME, output: path.join(h.dir, "w.logarchive") }), /is an Apple Watch/);
    const out = path.join(h.dir, "device.logarchive"); // exists from the previous test
    await h.error("log_collect", { device: DEVICE_NAME, output: out });
  });
});

describe("simulators", () => {
  it("log_stream and log_stream_start run `log` inside the booted simulator", async () => {
    const r = await h.json("log_stream", { simulator: "booted", process: "Ready", seconds: 1 });
    assert.equal(r.source, `simulator ${BOOTED_SIM}`);
    assert.deepEqual(messages(r).slice(0, 2), ["starting up", "ExampleApp ready"]);
    const s = await h.json("log_stream_start", { simulator: "Test Sim", process: "Ready" });
    const id = str(s, "session_id");
    await sleep(300);
    const stopped = await h.json("log_stream_stop", { session_id: id, collapse: "none" });
    assert.ok(messages(stopped).includes("ExampleApp ready"));
    assert.equal(messages(stopped).at(-1), "final line after SIGINT", "SIGINT did not reach `log` inside simctl spawn");
  });

  it("log_wait on a simulator", async () => {
    const r = await h.json("log_wait", { simulator: "booted", process: "Delayed", message_contains: "server ready", timeout_seconds: 10 });
    assert.equal(r.matched, true);
    assert.equal(r.source, `simulator ${BOOTED_SIM}`);
  });

  it("explains simulators that aren't booted", async () => {
    assert.match(await h.error("log_stream", { simulator: "Off Sim", seconds: 1 }), /is not booted/);
    assert.match(await h.error("log_stream_start", { simulator: "Nope" }), /No simulator named Nope/);
    assert.match(await h.error("log_wait", { simulator: SHUTDOWN_SIM, timeout_seconds: 1 }), /is not booted/);
  });
});
