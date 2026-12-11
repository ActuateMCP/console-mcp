/**
 * Regression tests from pre-publication QA of the log tools: results stay under the size budget (and a
 * read leaves what it couldn't return unread), collapse "all" keeps the newest groups, the collapse window
 * is reported, save_to writes what is returned, time ranges are checked and reported, session buffers hold
 * exactly buffer_entries, log_stream_list shows each session's options, a stream that dies gets a short
 * end_reason, log_summary's histogram is compact and optional, and log_wait needs a filter.
 */
import assert from "node:assert/strict";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { MAX_RESULT_CHARS } from "../src/core/respond.js";
import { messages, num, obj, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A stand-in for `log stream` for a few processes (everything else goes to the harness's fake):
 * - "Big": 80 entries "big 1".."big 80", each with a 1500-character message, then idles until SIGINT
 * - "Flood": 250 short entries "flood 1".."flood 250", then idles until SIGINT
 * - "SimGone" / "SimLate": print simctl's error for a simulator that is gone and exit 149 after 100 / 800 ms
 */
const QA_FAKE = `
const args = process.argv.slice(2);
const i = args.indexOf("--predicate");
const proc = /process == "([^"]+)"/.exec(i >= 0 ? args[i + 1] : "")?.[1];
const line = (msg) =>
  console.log(JSON.stringify({ timestamp: "2026-01-15 10:00:00.000000-0500", messageType: "Default", eventType: "logEvent",
    processImagePath: "/Applications/" + proc + ".app/Contents/MacOS/" + proc, processID: 4242,
    subsystem: "com.example.app", category: "qa", eventMessage: msg }));
if (proc === "SimGone" || proc === "SimLate") {
  process.stderr.write("An error was encountered processing the command (domain=com.example.SimError, code=405):\\n" +
    "Unable to lookup in current state: Shutdown\\nUnderlying error (domain=com.example.Other, code=3):\\n\\tBad or unknown session: X\\n");
  setTimeout(() => process.exit(149), proc === "SimGone" ? 100 : 800);
} else {
  if (proc === "Big") for (let n = 1; n <= 80; n++) line("big " + n + " " + "x".repeat(1500));
  if (proc === "Flood") for (let n = 1; n <= 250; n++) line("flood " + n);
  process.on("SIGINT", () => process.exit(0));
  setInterval(() => {}, 60_000);
}
`;

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** One `log show` ndjson line at 2026-01-15 10:00:<sec>.<n>, local offset -0500. */
function showLine(sec: number, n: number, message: string, proc = "ExampleApp"): string {
  return JSON.stringify({
    timestamp: `2026-01-15 10:${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}.${String(n).padStart(6, "0")}-0500`,
    messageType: "Default",
    processImagePath: `/Applications/${proc}.app/Contents/MacOS/${proc}`,
    processID: 4242,
    subsystem: "com.example.app",
    category: "qa",
    eventMessage: message,
  });
}

let h: Harness;
/** Makes a fake archive whose `log show` output is `messages`, one per second. */
async function archiveOf(name: string, msgs: string[]): Promise<string> {
  const dir = path.join(h.dir, `${name}.logarchive`);
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "entries.ndjson"), msgs.map((m, i) => showLine(i, i, m)).join("\n") + "\n");
  return dir;
}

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

before(async () => {
  h = await startHarness();
  const bin = path.join(h.dir, "bin");
  const script = path.join(h.dir, "qa-fake.mjs");
  await fs.writeFile(script, QA_FAKE);
  await fs.rename(path.join(bin, "log"), path.join(bin, "log-orig"));
  await fs.writeFile(
    path.join(bin, "log"),
    `#!/bin/sh\ncase "$1" in\n  stream) case "$*" in *Big*|*Flood*|*Sim*) exec ${shQuote(process.execPath)} ${shQuote(script)} "$@" ;; esac ;;\nesac\n` +
      `exec ${shQuote(path.join(bin, "log-orig"))} "$@"\n`,
  );
  await fs.chmod(path.join(bin, "log"), 0o755);
});
after(async () => h.close());

describe("results stay under the size budget", () => {
  it("log_show keeps the newest entries that fit and says how many it left out", async () => {
    const archive = await archiveOf("big", Array.from({ length: 60 }, (_, i) => `entry ${i + 1} ${"y".repeat(1900)}`));
    const r = await h.call("log_show", { archive, limit: 60 });
    assert.equal(r.isError, false, r.text);
    assert.ok(r.text.length <= MAX_RESULT_CHARS, `${r.text.length} chars`);
    const o = JSON.parse(r.text);
    const returned = num(o, "returned");
    assert.ok(returned > 5 && returned < 60);
    assert.equal(num(o, "trimmed_for_size"), 60 - returned);
    assert.match(str(o, "size_note"), /Lower `limit`/);
    assert.match(messages(o).at(-1) ?? "", /^entry 60 /);
  });

  it("log_stream_read returns what fits and leaves the rest unread, in order", async () => {
    const id = str(await h.json("log_stream_start", { process: "Big" }), "session_id");
    await receivedAtLeast(id, 80);
    const seen: string[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await h.call("log_stream_read", { session_id: id });
      assert.equal(r.isError, false, r.text);
      assert.ok(r.text.length <= MAX_RESULT_CHARS, `${r.text.length} chars`);
      const o = JSON.parse(r.text);
      seen.push(...messages(o).map((m) => m.split(" ").slice(0, 2).join(" ")));
      if (i === 0) {
        assert.ok(num(o, "trimmed_for_size") > 0);
        assert.match(str(o, "size_note"), /stay unread/);
        assert.equal(num(o, "unread"), 80 - num(o, "returned"));
        assert.equal(o.more, true);
      }
      if (o.more === false) break;
    }
    assert.deepEqual(seen, Array.from({ length: 80 }, (_, i) => `big ${i + 1}`));
    await h.json("log_stream_stop", { session_id: id });
  });

  it("log_stream_stop and log_wait stay under it too (log_wait keeps the first matches)", async () => {
    const id = str(await h.json("log_stream_start", { process: "Big" }), "session_id");
    await receivedAtLeast(id, 80);
    const w = await h.call("log_wait", { session_id: id, process: "Big", count: 100, timeout_seconds: 0 });
    assert.ok(w.text.length <= MAX_RESULT_CHARS, `${w.text.length} chars`);
    const wo = JSON.parse(w.text);
    assert.equal(num(wo, "matches_found"), 80);
    assert.ok(num(wo, "trimmed_for_size") > 0);
    assert.match(messages(wo, "matches")[0], /^big 1 /);

    const s = await h.call("log_stream_stop", { session_id: id });
    assert.ok(s.text.length <= MAX_RESULT_CHARS, `${s.text.length} chars`);
    const so = JSON.parse(s.text);
    assert.match(messages(so).at(-1) ?? "", /^big 80 /);
    assert.equal(num(so, "discarded_unread"), 80 - num(so, "returned"));
  });

  it("log_show's default limit is 50", async () => {
    const archive = await archiveOf("many", Array.from({ length: 80 }, (_, i) => `n ${i + 1}`));
    assert.equal(num(await h.json("log_show", { archive }), "returned"), 50);
  });
});

describe("collapse", () => {
  it("'all' with a small limit keeps the group that repeated most recently, listed by first occurrence", async () => {
    const archive = await archiveOf("still-repeating", ["ping", "other", "ping", "third", "ping"]);
    const one = await h.json("log_show", { archive, limit: 1, collapse: "all" });
    assert.deepEqual(messages(one), ["ping"]);
    assert.equal(objs(one, "entries")[0].repeats, 3);
    const two = await h.json("log_show", { archive, limit: 2, collapse: "all" });
    assert.deepEqual(messages(two), ["ping", "third"]);
  });

  it("says when repeat counts only cover the raw entries kept", async () => {
    const archive = await archiveOf("window", ["First", "Middle", ...Array<string>(45).fill("Last")]);
    const r = await h.json("log_show", { archive, limit: 2 });
    assert.equal(num(r, "total_matched"), 47);
    assert.equal(num(obj(r, "collapse_window"), "raw_entries"), 40);
    assert.equal(objs(r, "entries")[0].repeats, 40);

    // Every returned group lies inside the window: no note.
    const distinct = await archiveOf("distinct", Array.from({ length: 50 }, (_, i) => `d ${i + 1}`));
    const d = await h.json("log_show", { archive: distinct, limit: 1 });
    assert.equal(d.collapse_window, undefined);
  });
});

describe("save_to", () => {
  it("writes exactly the returned entries, with repeats", async () => {
    const archive = await archiveOf("save", ["a", "a", "b", "c", "c"]);
    const file = path.join(h.dir, "saved.jsonl");
    const r = await h.json("log_show", { archive, save_to: file });
    assert.equal(num(r, "returned"), 3);
    assert.equal(num(r, "saved_entries"), 3);
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((e) => e.message), ["a", "b", "c"]);
    assert.deepEqual(lines.map((e) => e.repeats), [2, undefined, 2]);
    assert.ok(typeof lines[0].last_time === "string");

    assert.match(await h.error("log_show", { archive, save_to: file }), /already exists/);
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 3);
  });

  it("checks the folder before running the query", async () => {
    const before = h.calls("log").length;
    assert.match(await h.error("log_show", { save_to: path.join(h.dir, "no-such-dir", "x.jsonl") }), /folder .* doesn't exist/);
    assert.equal(h.calls("log").length, before, "log ran anyway");
    assert.match(await h.error("log_show", { save_to: "" }), /save_to can't be empty/);
  });
});

describe("time ranges", () => {
  it("rejects start after end, and impossible dates", async () => {
    for (const tool of ["log_show", "log_summary"]) {
      assert.match(await h.error(tool, { start: "2026-01-15 10:00:00", end: "2026-01-14 10:00:00" }), /`start` .* is after `end`/);
      assert.match(await h.error(tool, { start: "2026-02-30" }), /No such date or time/);
    }
  });

  it("log_collect refuses a start in the future, on this Mac and a device", async () => {
    const output = path.join(h.dir, "future.logarchive");
    const before = h.calls("log").length;
    assert.match(await h.error("log_collect", { output, start: "2099-01-01 00:00:00" }), /in the future/);
    assert.match(await h.error("log_collect", { output, start: "2099-01-01", device: "Test" }), /in the future/);
    assert.equal(h.calls("log").length, before);
    assert.equal(existsSync(output), false);
  });

  it("log_show and log_summary report the range and level they used", async () => {
    const archive = await archiveOf("range", ["one", "two"]);
    const show = await h.json("log_show", { process: "ExampleApp", last: "2m", level: "info" });
    assert.deepEqual(show.range, { last: "2m" });
    assert.equal(show.level, "info");
    const sum = await h.json("log_summary", { start: "2026-01-15 09:00:00", end: "2026-01-15 11:00:00" });
    assert.deepEqual(sum.range, { start: "2026-01-15 09:00:00", end: "2026-01-15 11:00:00" });
    assert.equal(sum.level, "default");
    assert.equal((await h.json("log_show", { archive })).range, "whole archive");
    assert.deepEqual((await h.json("log_summary", { archive, last: "1h" })).range, { last: "1h", counted_from: "archive end" });
  });

  it("errors reading an archive name the archive, not this Mac", async () => {
    const archive = await archiveOf("err", ["x"]);
    for (const tool of ["log_show", "log_summary"]) {
      const err = await h.error(tool, { archive, predicate: "BOGUS" });
      assert.ok(err.includes(archive), err);
      assert.ok(!err.includes("this Mac"), err);
    }
  });
});

describe("recording sessions", () => {
  it("hold exactly buffer_entries unread entries", async () => {
    const id = str(await h.json("log_stream_start", { process: "Flood", buffer_entries: 100 }), "session_id");
    await receivedAtLeast(id, 250);
    const listed = objs(await h.json("log_stream_list"), "sessions").find((s) => s.session_id === id);
    assert.ok(listed);
    assert.equal(listed.unread, 100);
    assert.equal(listed.dropped, 150);
    const r = await h.json("log_stream_read", { session_id: id, collapse: "none" });
    assert.equal(num(r, "returned"), 100);
    assert.equal(messages(r)[0], "flood 151");
    assert.equal(num(r, "dropped"), 150);
    await h.json("log_stream_stop", { session_id: id });
  });

  it("log_stream_list shows level, buffer_entries and detail", async () => {
    const id = str(await h.json("log_stream_start", { process: "Ready", level: "info", buffer_entries: 500, detail: true }), "session_id");
    const s = objs(await h.json("log_stream_list"), "sessions").find((x) => x.session_id === id);
    assert.ok(s);
    assert.equal(s.level, "info");
    assert.equal(s.buffer_entries, 500);
    assert.equal(s.detail, true);
    await h.json("log_stream_stop", { session_id: id });
  });

  it("a stream that dies gets a short end_reason", async () => {
    const early = await h.error("log_stream_start", { process: "SimGone" });
    assert.match(early, /simulator shut down: Unable to lookup in current state: Shutdown$/);
    const id = str(await h.json("log_stream_start", { process: "SimLate" }), "session_id");
    await sleep(1000);
    const s = objs(await h.json("log_stream_list"), "sessions").find((x) => x.session_id === id);
    assert.equal(s?.end_reason, "log exited (code 149): the simulator shut down: Unable to lookup in current state: Shutdown");
    await h.json("log_stream_stop", { session_id: id });
  });
});

describe("log_summary histogram", () => {
  it("lists only buckets with entries, and can be left out", async () => {
    // Entries at 10:00:00 and 10:20:00: most buckets in between are empty.
    const dir = path.join(h.dir, "gaps.logarchive");
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "entries.ndjson"), [showLine(0, 0, "early"), showLine(1200, 1, "late")].join("\n") + "\n");
    const r = await h.json("log_summary", { archive: dir });
    const buckets = objs(r, "histogram");
    assert.equal(buckets.length, 2);
    assert.ok(buckets.every((b) => b.count === 1 && b.errors === undefined));
    const off = await h.json("log_summary", { archive: dir, histogram: false });
    assert.equal(off.histogram, undefined);
    assert.equal(off.bucket_seconds, undefined);
  });
});

describe("log_wait", () => {
  it("needs at least one filter", async () => {
    assert.match(await h.error("log_wait", { timeout_seconds: 1 }), /needs at least one filter/);
    const id = str(await h.json("log_stream_start", { process: "Ready" }), "session_id");
    assert.match(await h.error("log_wait", { session_id: id, timeout_seconds: 0 }), /needs at least one filter/);
    assert.match(await h.error("log_wait", { session_id: id, process: "", timeout_seconds: 0 }), /needs at least one filter/);
    await h.json("log_stream_stop", { session_id: id });
  });
});
