/**
 * Live tests against this Mac's real /usr/bin/log. They run on macOS unless CONSOLE_MCP_SKIP_LIVE is set.
 * Messages are written with /usr/bin/logger and a random token, so nothing depends on what else is logging.
 *
 * Optional device tests run only when CONSOLE_MCP_TEST_DEVICE names a connected iPhone/iPad (name or UDID);
 * they use the real xcrun/devicectl and idevicesyslog.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { arr, messages, num, objs, parseObject, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

const LIVE = process.platform === "darwin" && !process.env.CONSOLE_MCP_SKIP_LIVE;
const DEVICE = process.env.CONSOLE_MCP_TEST_DEVICE;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function logger(message: string): Promise<void> {
  return new Promise((resolve, reject) =>
    execFile("/usr/bin/logger", ["-t", "console-mcp-test", message], (err) => (err ? reject(err) : resolve())),
  );
}

const token = (what: string) => `console-mcp-test-${what}-${randomUUID()}`;

describe("live: this Mac's unified log", { skip: LIVE ? false : "needs macOS, and CONSOLE_MCP_SKIP_LIVE unset" }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness({ realLog: true });
  });
  after(async () => {
    await h.close();
  });

  it("log_show --last 1m on a common process", async () => {
    const r = await h.json("log_show", { process: "kernel", last: "1m", limit: 50 }, 30_000);
    assert.equal(r.source, "this Mac");
    assert.equal(r.predicate, 'process == "kernel"');
    for (const e of objs(r, "entries")) {
      assert.equal(e.process, "kernel");
      assert.match(str(e, "time"), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+[+-]\d{4}$/);
    }
  });

  it("log_show finds a message written with logger", async () => {
    const t = token("show");
    await logger(t);
    let found: string[] = [];
    for (let i = 0; i < 10 && found.length === 0; i++) {
      if (i) await sleep(500);
      found = messages(await h.json("log_show", { process: "logger", message_contains: t, last: "1m" }, 30_000));
    }
    assert.deepEqual(found, [t]);
  });

  it("a recording session catches a logger message (log_wait on the session)", async () => {
    const t = token("session");
    const s = await h.json("log_stream_start", { process: "logger", max_seconds: 60 });
    const id = str(s, "session_id");
    try {
      await sleep(1000); // let `log stream` attach
      await logger(t);
      const w = await h.json("log_wait", { session_id: id, message_contains: t, timeout_seconds: 10 }, 20_000);
      assert.equal(w.matched, true, JSON.stringify(w).slice(0, 500));
      assert.deepEqual(messages(w, "matches"), [t]);
      const read = await h.json("log_stream_read", { session_id: id });
      assert.ok(messages(read).includes(t));
    } finally {
      const stopped = await h.json("log_stream_stop", { session_id: id });
      assert.equal(stopped.running, false);
    }
  });

  it("log_wait catches a delayed logger message", async () => {
    const t = token("wait");
    const write = sleep(2000).then(() => logger(t));
    const w = await h.json("log_wait", { process: "logger", message_contains: t, timeout_seconds: 12 }, 20_000);
    await write;
    assert.equal(w.matched, true, JSON.stringify(w).slice(0, 500));
    assert.deepEqual(messages(w, "matches"), [t]);
    assert.ok(num(w, "waited_ms") >= 1500);
  });

  it("log_summary on the last minute", async () => {
    const r = await h.call("log_summary", { last: "1m", top: 5 }, 60_000);
    assert.equal(r.isError, false, r.text);
    const s = parseObject(r.text);
    assert.ok(num(s, "total") > 0, "nothing logged in the last minute?");
    assert.ok(objs(s, "top_processes").length > 0);
    assert.ok(arr(s, "histogram").length > 0);
  });
});

describe("live: a connected device", { skip: LIVE && DEVICE ? false : "set CONSOLE_MCP_TEST_DEVICE to a connected device's name or UDID" }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness({ realLog: true, realDevices: true });
  });
  after(async () => {
    await h.close();
  });

  it("list_devices shows it", async () => {
    const r = await h.json("list_devices", { include_simulators: false }, 60_000);
    assert.ok(objs(r, "devices").some((d) => d.name === DEVICE || d.udid === DEVICE), JSON.stringify(r).slice(0, 500));
  });

  it("list_device_crash_reports works", async () => {
    const r = await h.json("list_device_crash_reports", { device: DEVICE, limit: 5 }, 120_000);
    assert.equal(typeof r.total, "number");
  });

  it("log_stream streams it for a few seconds", async () => {
    const r = await h.json("log_stream", { device: DEVICE, seconds: 3, max_entries: 50 }, 60_000);
    assert.match(str(r, "source"), /^device /);
    assert.ok(Array.isArray(r.entries));
  });
});
