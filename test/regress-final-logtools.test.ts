/**
 * Regression tests: recording-session times are local with the UTC offset; `limit` / `max_entries`
 * count entries after collapsing; log_stream says why it stopped; log_collect reports size, time range
 * and duration.
 */
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { localStamp } from "../src/core/time.js";
import { DEVICE_NAME } from "./helpers/constants.js";
import { messages, num, obj, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A stand-in for `log stream` / `log collect` (other commands go to the harness's fake):
 * - stream, process "Pairs": a a b b c c d d, then idles until SIGINT
 * - stream, process "Spread": a b a c a, then idles until SIGINT
 * - collect: an archive with a synthetic Info.plist (time range below) and a 3000-byte data file
 */
const EXTRA_FAKE = `
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const flag = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const line = (msg) =>
  console.log(JSON.stringify({ timestamp: "2026-01-15 10:00:00.000000-0500", messageType: "Default",
    processImagePath: "/Applications/ExampleApp.app/Contents/MacOS/ExampleApp", processID: 4242,
    subsystem: "com.example.app", category: "test", eventMessage: msg }));
if (args[0] === "collect") {
  const out = flag("--output");
  fs.mkdirSync(out);
  const ref = (ns) => "<dict><key>WallTime</key><integer>" + ns + "</integer></dict>";
  fs.writeFileSync(path.join(out, "Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
    "<key>EndTimeRef</key>" + ref("1768489260000000000") +
    "<key>PersistMetadata</key><dict><key>OldestTimeRef</key>" + ref("1768489200000000000") + "</dict>" +
    "<key>LiveMetadata</key><dict><key>OldestTimeRef</key>" + ref("1768489230000000000") + "</dict>" +
    "</dict></plist>\\n");
  fs.mkdirSync(path.join(out, "Persist"));
  fs.writeFileSync(path.join(out, "Persist", "0.tracev3"), Buffer.alloc(3000, 1));
} else {
  const proc = /process == "([^"]+)"/.exec(flag("--predicate") ?? "")?.[1];
  const seq = proc === "Pairs" ? ["a", "a", "b", "b", "c", "c", "d", "d"] : ["a", "b", "a", "c", "a"];
  for (const m of seq) line(m);
  process.on("SIGINT", () => process.exit(0));
  setInterval(() => {}, 60_000);
}
`;

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const LOCAL_MS = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}[+-]\d{4}$/;

let h: Harness;
before(async () => {
  h = await startHarness();
  const bin = path.join(h.dir, "bin");
  const script = path.join(h.dir, "extra-fake.mjs");
  await fs.writeFile(script, EXTRA_FAKE);
  await fs.rename(path.join(bin, "log"), path.join(bin, "log-orig"));
  await fs.writeFile(
    path.join(bin, "log"),
    `#!/bin/sh\ncase "$1" in\n  collect) exec ${shQuote(process.execPath)} ${shQuote(script)} "$@" ;;\n` +
      `  stream) case "$*" in *Pairs*|*Spread*) exec ${shQuote(process.execPath)} ${shQuote(script)} "$@" ;; esac ;;\nesac\n` +
      `exec ${shQuote(path.join(bin, "log-orig"))} "$@"\n`,
  );
  await fs.chmod(path.join(bin, "log"), 0o755);
});
after(async () => h.close());

async function receivedAtLeast(id: string, n: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const s = objs(await h.json("log_stream_list"), "sessions").find((x) => x.session_id === id);
    const got = s && typeof s.received === "number" ? s.received : 0;
    if (got >= n) return;
    assert.ok(Date.now() < deadline, `session ${id} received only ${got} of ${n} entries`);
    await sleep(50);
  }
}

describe("times", () => {
  it("recording sessions give started/ended as local time with the offset, like log entries", async () => {
    const started = await h.json("log_stream_start", { process: "Ready" });
    assert.match(str(started, "started"), LOCAL_MS);
    const id = str(started, "session_id");
    const listed = objs(await h.json("log_stream_list"), "sessions").find((s) => s.session_id === id);
    assert.match(String(listed?.started), LOCAL_MS);
    const stopped = await h.json("log_stream_stop", { session_id: id });
    assert.match(str(stopped, "started"), LOCAL_MS);
    assert.match(str(stopped, "ended"), LOCAL_MS);
  });

  it("localStamp can add milliseconds", () => {
    const t = new Date(2026, 0, 15, 10, 0, 1, 23);
    assert.match(localStamp(t, { ms: true }), /^2026-01-15 10:00:01\.023[+-]\d{4}$/);
    assert.match(localStamp(t), /^2026-01-15 10:00:01[+-]\d{4}$/);
  });
});

describe("limit counts collapsed entries", () => {
  let archive: string;
  before(async () => {
    // The fake `log show <archive>` reads <archive>/entries.ndjson: "msg 1".."msg 15", each twice in a row.
    archive = path.join(h.dir, "pairs.logarchive");
    await fs.mkdir(archive);
    const lines: string[] = [];
    for (let i = 1; i <= 15; i++) {
      for (let k = 0; k < 2; k++) {
        lines.push(
          JSON.stringify({
            timestamp: `2026-01-15 10:00:${String(i).padStart(2, "0")}.00000${k}-0500`,
            messageType: "Default",
            processImagePath: "/Applications/ExampleApp.app/Contents/MacOS/ExampleApp",
            processID: 4242,
            subsystem: "com.example.app",
            category: "test",
            eventMessage: `msg ${i}`,
          }),
        );
      }
    }
    await fs.writeFile(path.join(archive, "entries.ndjson"), lines.join("\n") + "\n");
  });

  it("log_show returns `limit` entries after collapsing, and saves the entries it returns", async () => {
    const saved = path.join(h.dir, "saved.jsonl");
    const r = await h.json("log_show", { archive, limit: 5, save_to: saved });
    assert.equal(num(r, "total_matched"), 30);
    assert.equal(num(r, "returned"), 5);
    assert.equal(num(r, "collapsed_from"), 10);
    assert.deepEqual(messages(r), ["msg 11", "msg 12", "msg 13", "msg 14", "msg 15"]);
    assert.ok(objs(r, "entries").every((e) => e.repeats === 2));
    assert.equal(readFileSync(saved, "utf8").trim().split("\n").length, 5);

    const none = await h.json("log_show", { archive, limit: 5, collapse: "none" });
    assert.equal(num(none, "returned"), 5);
    assert.equal(none.collapsed_from, undefined);
  });

  it("log_stream stops at max_entries collapsed entries and says why", async () => {
    const r = await h.json("log_stream", { process: "Pairs", seconds: 10, max_entries: 3 });
    assert.equal(r.stop_reason, "max_entries");
    assert.equal(r.stopped_early, true);
    assert.deepEqual(messages(r), ["a", "b", "c"]);
    assert.equal(num(r, "collapsed_from"), 5);

    const all = await h.json("log_stream", { process: "Spread", seconds: 10, max_entries: 3, collapse: "all" });
    assert.deepEqual(messages(all), ["a", "b", "c"]);
    assert.equal(objs(all, "entries")[0].repeats, 2);
  });

  it("log_stream reports seconds and exits as stop reasons", async () => {
    const timed = await h.json("log_stream", { process: "Ready", seconds: 1 });
    assert.equal(timed.stop_reason, "seconds");
    assert.equal(timed.stopped_early, false);
    const exited = await h.json("log_stream", { process: "Exits", seconds: 10 });
    assert.equal(exited.stop_reason, "exited");
  });

  it("log_stream_read returns `limit` collapsed entries and marks everything they cover read", async () => {
    const id = str(await h.json("log_stream_start", { process: "Pairs" }), "session_id");
    await receivedAtLeast(id, 8);
    const r1 = await h.json("log_stream_read", { session_id: id, limit: 2 });
    assert.deepEqual(messages(r1), ["a", "b"]);
    assert.equal(num(r1, "collapsed_from"), 4);
    assert.equal(num(r1, "unread"), 4);
    assert.equal(r1.more, true);
    const r2 = await h.json("log_stream_read", { session_id: id, limit: 5 });
    assert.deepEqual(messages(r2), ["c", "d"]);
    assert.equal(num(r2, "delivered"), 8);
    await h.json("log_stream_stop", { session_id: id });
  });

  it("with collapse 'all', a read takes every repeat of the entries it returns", async () => {
    const id = str(await h.json("log_stream_start", { process: "Spread" }), "session_id");
    await receivedAtLeast(id, 5);
    const r1 = await h.json("log_stream_read", { session_id: id, limit: 1, collapse: "all" });
    assert.deepEqual(messages(r1), ["a"]);
    assert.equal(objs(r1, "entries")[0].repeats, 3);
    assert.equal(num(r1, "unread"), 2);
    const r2 = await h.json("log_stream_read", { session_id: id, collapse: "all" });
    assert.deepEqual(messages(r2), ["b", "c"]);
    await h.json("log_stream_stop", { session_id: id });
  });

  it("log_stream_stop returns the newest `limit` collapsed entries", async () => {
    const id = str(await h.json("log_stream_start", { process: "Pairs" }), "session_id");
    await receivedAtLeast(id, 8);
    const r = await h.json("log_stream_stop", { session_id: id, limit: 2 });
    assert.deepEqual(messages(r), ["c", "d"]);
    assert.equal(num(r, "collapsed_from"), 4);
    assert.equal(num(r, "discarded_unread"), 4);
  });
});

describe("log_collect", () => {
  it("reports size, the archive's time range, duration and free space", async () => {
    const out = path.join(h.dir, "synthetic.logarchive");
    const r = await h.json("log_collect", { output: out, last: "1m" });
    assert.equal(r.archive, out);
    assert.ok(num(r, "size_bytes") >= 3000);
    assert.match(str(r, "size"), /^\d+\.\d (KB|MB|GB)$/);
    const range = obj(r, "time_range");
    // The oldest of the parts' OldestTimeRef, to EndTimeRef.
    assert.equal(range.start, localStamp(1768489200000));
    assert.equal(range.end, localStamp(1768489260000));
    assert.equal(typeof r.took_seconds, "number");
    assert.match(str(r, "disk_free"), /^\d+\.\d (KB|MB|GB)$/);
    assert.match(str(r, "warning"), /large/);
  });

  it("reports size and duration for a device archive too", async () => {
    const out = path.join(h.dir, "device.logarchive");
    const r = await h.json("log_collect", { device: DEVICE_NAME, output: out }, 60_000);
    assert.ok(num(r, "size_bytes") > 0);
    assert.equal(typeof r.took_seconds, "number");
    assert.equal(r.time_range, undefined, "the fake device archive's Info.plist has no times");
  });
});
