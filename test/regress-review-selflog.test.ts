/**
 * Regression tests: the server's own `log` processes don't show up in results (they log their own
 * argv, which matches message_contains), and empty results come with a hint.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { closeNames } from "../src/core/run.js";
import { messages, num } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

/**
 * A stand-in for `log` (and for `xcrun simctl spawn <udid> log`) that prints `log`'s own
 * "log run noninteractively ... args:" line the way the real one logs it, plus unrelated entries.
 * Every run started directly appends its pid to a file and prints a self line for every pid so far,
 * so earlier (already exited) runs show up too.
 */
const SELF_FAKE = `
import fs from "node:fs";
const [mode, pidFile, ...argv] = process.argv.slice(2);
// Now, in log's format: a line counts as ours only if logged while our process ran.
const p2 = (n, w = 2) => String(n).padStart(w, "0");
const stamp = (d = new Date(), o = -d.getTimezoneOffset()) =>
  d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" +
  p2(d.getSeconds()) + "." + p2(d.getMilliseconds(), 3) + "000" + (o < 0 ? "-" : "+") + p2(Math.floor(Math.abs(o) / 60)) + p2(Math.abs(o) % 60);
const line = (pid, proc, msg) =>
  console.log(JSON.stringify({ timestamp: stamp(), messageType: "Default", processImagePath: proc,
    processID: pid, senderImagePath: proc, subsystem: "com.example.selftest", eventMessage: msg }));
const quoted = (a) => a.map((x) => "'" + x + "'").join(" ");
if (mode === "sim") {
  // argv: simctl spawn <udid> log <args...>; inside a simulator the pid is not one the server knows.
  const msg = "log run noninteractively, parent: 4000 (launchd_sim), args: 'log' " + quoted(argv.slice(4));
  line(4001, "/sim/usr/bin/log", msg.length > 2000 ? msg.slice(0, 2000) + "…[truncated]" : msg);
} else {
  fs.appendFileSync(pidFile, process.pid + "\\n");
  for (const pid of fs.readFileSync(pidFile, "utf8").split("\\n").filter(Boolean).map(Number)) {
    line(pid, "/usr/bin/log", "log run noninteractively, parent: 1 (node), args: '/usr/bin/log' " + quoted(argv));
  }
  // The same command run by someone else (different pid): kept.
  line(3, "/usr/bin/log", "log run noninteractively, parent: 2 (zsh), args: '/usr/bin/log' " + quoted(argv));
}
// Mentions log and the arguments but isn't from our process: kept.
line(5, "/usr/bin/ExampleTool", "ran log " + quoted(argv));
`;

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

describe("own log processes are left out", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
    const bin = path.join(h.dir, "bin");
    const script = path.join(h.dir, "self-fake.mjs");
    const pids = path.join(h.dir, "self-pids");
    await fs.writeFile(script, SELF_FAKE);
    const node = shQuote(process.execPath);
    await fs.writeFile(path.join(bin, "log"), `#!/bin/sh\nexec ${node} ${shQuote(script)} mac ${shQuote(pids)} "$@"\n`);
    // Keep the harness's fake xcrun for everything but `simctl spawn`.
    await fs.rename(path.join(bin, "xcrun"), path.join(bin, "xcrun-orig"));
    await fs.writeFile(
      path.join(bin, "xcrun"),
      `#!/bin/sh\nif [ "$1" = simctl ] && [ "$2" = spawn ]; then exec ${node} ${shQuote(script)} sim - "$@"; fi\n` +
        `exec ${shQuote(path.join(bin, "xcrun-orig"))} "$@"\n`,
    );
    await fs.chmod(path.join(bin, "xcrun"), 0o755);
  });
  after(async () => h.close());

  it("hides entries from the log processes it started, including earlier ones, and counts them", async () => {
    const first = await h.json("log_show", { message_contains: "selftest-token" });
    assert.equal(num(first, "hidden_own_entries"), 1);
    assert.equal(num(first, "total_matched"), 2);
    assert.ok(messages(first).every((m) => m.includes("selftest-token")));
    assert.ok(messages(first).some((m) => m.startsWith("log run noninteractively, parent: 2 (zsh)")), "someone else's log run is kept");
    assert.ok(messages(first).some((m) => m.startsWith("ran log ")), "unrelated lines mentioning log are kept");

    const second = await h.json("log_show", { message_contains: "selftest-token" });
    assert.equal(num(second, "hidden_own_entries"), 2, "the first run's line is hidden too");
    assert.equal(num(second, "total_matched"), 2);
  });

  it("hides a simulator log's line carrying exactly our arguments, even when truncated", async () => {
    const r = await h.json("log_show", { simulator: "booted", message_contains: "selftest-sim" });
    assert.equal(num(r, "hidden_own_entries"), 1);
    assert.deepEqual(messages(r).map((m) => m.slice(0, 8)), ["ran log "]);

    const long = await h.json("log_show", { simulator: "booted", message_contains: "x".repeat(2100) });
    assert.equal(num(long, "hidden_own_entries"), 1);
    assert.equal(num(long, "total_matched"), 1);
  });

  it("log_stream leaves them out too", async () => {
    const r = await h.json("log_stream", { message_contains: "selftest-stream", seconds: 1 });
    assert.ok(num(r, "hidden_own_entries") >= 1);
    assert.ok(messages(r).every((m) => !m.startsWith("log run noninteractively, parent: 1 (node)")));
    assert.ok(messages(r).some((m) => m.startsWith("log run noninteractively, parent: 2 (zsh)")));
  });
});

describe("empty results come with a hint", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => h.close());

  it("log_show explains an exact, case-sensitive process name and suggests running ones", async () => {
    // The test runner itself runs as `node`, so NODE has a close running match.
    const r = await h.json("log_show", { process: "NODE" });
    assert.equal(num(r, "total_matched"), 0);
    const hint = String(r.hint);
    assert.match(hint, /exactly \(case-sensitive\)/);
    assert.match(hint, /Running with similar names: .*\bnode\b/);
    assert.match(hint, /level "info"\/"debug"/);
    assert.match(hint, /time range/);
  });

  it("mentions message_type, and leaves out the level when only errors/faults were asked for", async () => {
    const r = await h.json("log_show", { process: "no_such_process_zz", message_type: ["fault"] });
    const hint = String(r.hint);
    assert.match(hint, /message_type limits it to fault/);
    assert.doesNotMatch(hint, /level/);
  });

  it("no hint when something matched", async () => {
    const r = await h.json("log_show", {});
    assert.ok(num(r, "total_matched") > 0);
    assert.equal(r.hint, undefined);
    assert.equal(r.hidden_own_entries, undefined, "omitted when nothing was hidden");
  });

  it("log_stream and an empty recording session get a hint", async () => {
    const r = await h.json("log_stream", { process: "no_such_process_zz", seconds: 1 });
    assert.equal(num(r, "returned"), 0);
    assert.match(String(r.hint), /Nothing matched in 1 s/);
    const s = await h.json("log_stream_start", { process: "no_such_process_zz", max_seconds: 5 });
    const read = await h.json("log_stream_read", { session_id: String(s.session_id) });
    assert.match(String(read.hint), /exactly \(case-sensitive\)/);
    await h.json("log_stream_stop", { session_id: String(s.session_id) });
  });

  it("closeNames ranks same-name, prefix and substring matches, at most 5", () => {
    const running = ["Finder", "logd", "syslogd", "log", "kernel_task", "a", "Safari", "logd_helper", "modelcatalogd", "xlogdx"];
    assert.deepEqual(closeNames("Findr", ["Finder", "launchd"]), ["Finder"]);
    assert.deepEqual(closeNames("bluetoothdd", ["bluetoothd", "kernel"]), ["bluetoothd"]);
    assert.deepEqual(closeNames("abcd", ["wxyz"]), []);
    assert.deepEqual(closeNames("finder", running), ["Finder"]);
    assert.deepEqual(closeNames("LOGD", running), ["logd", "log", "logd_helper", "xlogdx", "syslogd"]);
    assert.deepEqual(closeNames("definitely_not_a_process", running), []);
  });
});
