/**
 * End-to-end tests of the unified-log tools over MCP, against a fake `log` (test/fakes/fake.ts):
 * log_show, log_stream, recording sessions, log_wait, log_summary, log_collect and saved searches.
 */
import assert from "node:assert/strict";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { BOOTED_SIM, SHUTDOWN_SIM } from "./helpers/constants.js";
import { arr, isRecord, messages, num, obj, objs, parseObject, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

/** The args of the most recent fake `log` run whose first arg is `verb`. */
function lastLog(verb: string): string[] {
  const runs = h.calls("log").filter((a) => a[0] === verb);
  assert.ok(runs.length > 0, `log ${verb} never ran`);
  return runs[runs.length - 1];
}

/** Poll log_stream_list until the session has received `n` entries (or 10 s pass). */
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

function argAfter(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

describe("log_show", () => {
  it("returns matching entries oldest first, with --last 5m by default", async () => {
    const r = await h.json("log_show", { collapse: "none" });
    assert.equal(r.source, "this Mac");
    assert.equal(r.predicate, null);
    assert.equal(num(r, "total_matched"), 11); // 13 fixture entries minus one Info and one Debug
    assert.equal(num(r, "returned"), 11);
    const m = messages(r);
    assert.equal(m[0], "ExampleApp launched (build 12)");
    assert.equal(m[m.length - 1], "Timeout after 30.5s talking to 10.0.0.1:443");
    const args = lastLog("show");
    assert.equal(argAfter(args, "--style"), "ndjson");
    assert.equal(argAfter(args, "--last"), "5m");
    assert.ok(!args.includes("--info"));
    assert.ok(!args.includes("--predicate"));
  });

  it("passes structured filters as one NSPredicate", async () => {
    const r = await h.json("log_show", {
      process: "ExampleApp",
      message_type: ["error", "fault"],
      exclude: { message_contains: ["nil"] },
      last: "1h",
    });
    const pred = 'process == "ExampleApp" AND (messageType == error OR messageType == fault) AND NOT eventMessage CONTAINS[c] "nil"';
    assert.equal(r.predicate, pred);
    assert.deepEqual(messages(r), ["Failed to load image 42 from cache"]);
    const args = lastLog("show");
    assert.equal(argAfter(args, "--predicate"), pred);
    assert.equal(argAfter(args, "--last"), "1h");
  });

  it("quotes values safely", async () => {
    const r = await h.json("log_show", { process: 'Weird "Name" \\ x' });
    assert.equal(r.predicate, 'process == "Weird \\"Name\\" \\\\ x"');
    assert.equal(num(r, "total_matched"), 0);
  });

  it("library and subsystem filters", async () => {
    const r = await h.json("log_show", { library: "libnetwork.dylib", subsystem: "com.example.daemon", collapse: "none" });
    assert.equal(r.predicate, 'subsystem == "com.example.daemon" AND senderImagePath ENDSWITH[c] "/libnetwork.dylib"');
    assert.equal(num(r, "total_matched"), 5);
    for (const e of objs(r, "entries")) assert.equal(e.sender, "libnetwork.dylib");
  });

  it("level info and debug add --info / --debug", async () => {
    const info = await h.json("log_show", { level: "info", process: "ExampleApp" });
    assert.ok(messages(info).includes("loading view 0x7fa1c0012345"));
    assert.ok(!messages(info).includes("debug detail 7"));
    assert.ok(lastLog("show").includes("--info"));
    const debug = await h.json("log_show", { level: "debug", process: "ExampleApp" });
    assert.ok(messages(debug).includes("debug detail 7"));
    assert.ok(lastLog("show").includes("--debug"));
  });

  it("signposts adds --signpost", async () => {
    await h.json("log_show", { signposts: true, process: "ExampleApp" });
    assert.ok(lastLog("show").includes("--signpost"));
  });

  it("collapses repeats: consecutive (default), all, none", async () => {
    const consecutive = await h.json("log_show", {});
    const ce = objs(consecutive, "entries");
    assert.equal(num(consecutive, "collapsed_from"), 11);
    assert.equal(num(consecutive, "returned"), 9);
    assert.equal(ce[1].message, "Connection reset (code 54)");
    assert.equal(ce[1].repeats, 3);
    assert.equal(ce[1].time, "2026-01-15 09:59:59.000000-0500");
    assert.equal(ce[1].last_time, "2026-01-15 10:00:01.000000-0500");
    assert.deepEqual(ce[1].pids, [77, 78]);
    assert.equal(ce[2].repeats, undefined);

    const all = await h.json("log_show", { collapse: "all" });
    const ae = objs(all, "entries");
    assert.equal(ae.length, 7);
    // The relaunch (another pid) merges into the first launch line.
    assert.equal(ae[0].message, "ExampleApp launched (build 12)");
    assert.equal(ae[0].repeats, 2);
    assert.deepEqual(ae[0].pids, [4242, 4250]);
    assert.equal(ae[1].repeats, 4);

    const none = await h.json("log_show", { collapse: "none" });
    assert.equal(objs(none, "entries").length, 11);
    assert.equal(none.collapsed_from, undefined);
  });

  it("limit keeps the most recent entries but counts every match", async () => {
    const r = await h.json("log_show", { limit: 2, collapse: "none" });
    assert.equal(num(r, "total_matched"), 11);
    assert.deepEqual(messages(r), ["Service ExampleApp spawned with pid 4250", "Timeout after 30.5s talking to 10.0.0.1:443"]);
  });

  it("detail adds details with exact 64-bit IDs", async () => {
    const r = await h.json("log_show", { process: "ExampleApp", detail: true, collapse: "none" });
    const [first] = objs(r, "entries");
    const d = obj(first, "details");
    assert.equal(d.trace_id, "12345678901234567891");
    assert.equal(d.thread_id, 1001);
    assert.equal(d.format_string, "%{public}@ launched (build %d)");
    const fault = objs(r, "entries").find((e) => e.type === "Fault");
    assert.ok(fault);
    assert.deepEqual(obj(obj(fault, "details"), "signpost"), { id: "9876543210987654321", name: "Render", type: "event", scope: "process" });
  });

  it("start/end are passed through", async () => {
    const r = await h.json("log_show", { start: "2026-01-15 10:00:00", end: "2026-01-15 10:00:04", collapse: "none" });
    const args = lastLog("show");
    assert.equal(argAfter(args, "--start"), "2026-01-15 10:00:00");
    assert.equal(argAfter(args, "--end"), "2026-01-15 10:00:04");
    assert.ok(!args.includes("--last"));
    assert.equal(typeof r.total_matched, "number");
  });

  it("save_to writes the returned entries as JSON lines", async () => {
    const file = path.join(h.dir, "saved-show.jsonl");
    const r = await h.json("log_show", { process: "OtherDaemon", save_to: file, collapse: "none" });
    assert.equal(r.saved_to, file);
    const lines = (await fs.readFile(file, "utf8")).trim().split("\n");
    assert.equal(lines.length, 5);
    for (const l of lines) assert.equal(parseObject(l).process, "OtherDaemon");
  });

  it("reads an archive instead of the live store", async () => {
    const archive = path.join(h.dir, "test.logarchive");
    await fs.mkdir(archive);
    await fs.writeFile(
      path.join(archive, "entries.ndjson"),
      JSON.stringify({ timestamp: "2026-01-15 08:00:00.000000-0500", messageType: "Default", processImagePath: "/usr/libexec/ArchivedThing", processID: 9, eventMessage: "from the archive" }) + "\n",
    );
    const r = await h.json("log_show", { archive });
    assert.equal(r.source, archive);
    assert.deepEqual(messages(r), ["from the archive"]);
    const args = lastLog("show");
    assert.equal(args[1], archive);
    assert.ok(!args.includes("--last"), "an archive without `last` should be read whole");
  });

  it("runs inside a booted simulator via simctl spawn", async () => {
    const r = await h.json("log_show", { simulator: "booted", process: "ExampleApp" });
    assert.equal(r.source, `simulator ${BOOTED_SIM}`);
    assert.ok(messages(r).length > 0);
    const spawn = h.calls("xcrun").find((a) => a[0] === "simctl" && a[1] === "spawn");
    assert.deepEqual(spawn?.slice(0, 5), ["simctl", "spawn", BOOTED_SIM, "log", "show"]);
    const byName = await h.json("log_show", { simulator: "Test Sim" });
    assert.equal(byName.source, `simulator ${BOOTED_SIM}`);
  });

  it("explains simulator problems", async () => {
    assert.match(await h.error("log_show", { simulator: "Off Sim" }), /Simulator Off Sim is not booted \(state: Shutdown\)/);
    assert.match(await h.error("log_show", { simulator: SHUTDOWN_SIM }), /is not booted/);
    assert.match(await h.error("log_show", { simulator: "Nope Sim" }), /No simulator named Nope Sim/);
  });

  it("reports a bad predicate with log's own message", async () => {
    const e = await h.error("log_show", { predicate: "BOGUS ==" });
    assert.match(e, /log show failed \(this Mac\): log: Invalid predicate/);
  });

  it("rejects bad argument combinations", async () => {
    assert.match(await h.error("log_show", { end: "2026-01-15 10:00:00" }), /`end` needs `start`/);
    assert.match(await h.error("log_show", { start: "2026-01-15", last: "5m" }), /either `last` or `start`/);
    assert.match(await h.error("log_show", { archive: "/x.logarchive", simulator: "booted" }), /either `archive` or `simulator`/);
    assert.match(await h.error("log_show", { save_to: "relative.jsonl" }), /save_to must be an absolute path/);
    await h.error("log_show", { last: "5 minutes" });
    await h.error("log_show", { start: "yesterday" });
    await h.error("log_show", { limit: 0 });
    await h.error("log_show", { limit: 5001 });
    await h.error("log_show", { collapse: "sometimes" });
    await h.error("log_show", { message_type: ["warning"] });
    await h.error("log_show", { exclude: { pid: [1] } });
    await h.error("log_show", { pid: 1.5 });
  });

  it("reports an unwritable save_to", async () => {
    await h.error("log_show", { save_to: path.join(h.dir, "no", "such", "dir", "out.jsonl") });
  });
});

describe("log_stream (blocking)", () => {
  it("captures for `seconds` and stops the stream", async () => {
    const t0 = Date.now();
    const r = await h.json("log_stream", { process: "Ready", seconds: 1 });
    assert.ok(Date.now() - t0 >= 900);
    assert.equal(r.stopped_early, false);
    assert.equal(r.predicate, 'process == "Ready"');
    const m = messages(r);
    assert.deepEqual(m.slice(0, 2), ["starting up", "ExampleApp ready"]);
    assert.ok(m.some((x) => x.startsWith("heartbeat")));
    const args = lastLog("stream");
    assert.equal(argAfter(args, "--style"), "ndjson");
    assert.equal(argAfter(args, "--level"), "default");
  });

  it("stops early at max_entries", async () => {
    const r = await h.json("log_stream", { process: "Burst500", seconds: 20, max_entries: 10, collapse: "none" });
    assert.equal(r.stopped_early, true);
    assert.equal(num(r, "returned"), 10);
    assert.deepEqual(messages(r).slice(0, 2), ["burst 1", "burst 2"]);
  });

  it("collapses repeats", async () => {
    const r = await h.json("log_stream", { process: "Repeat", seconds: 1 });
    const [e] = objs(r, "entries");
    assert.equal(e.message, "same message");
    assert.equal(e.repeats, 5);
  });

  it("passes level and signposts", async () => {
    await h.json("log_stream", { process: "Exits", seconds: 1, level: "debug", signposts: true });
    const args = lastLog("stream");
    assert.equal(argAfter(args, "--level"), "debug");
    assert.ok(args.includes("--signpost"));
  });

  it("fails on a bad predicate", async () => {
    assert.match(await h.error("log_stream", { predicate: "BOGUS", seconds: 1 }), /log stream failed \(this Mac\): log: Invalid predicate/);
  });

  it("rejects out-of-range seconds", async () => {
    await h.error("log_stream", { seconds: 0 });
    await h.error("log_stream", { seconds: 121 });
  });
});

describe("recording sessions", () => {
  it("start / list / read / stop", async () => {
    const started = await h.json("log_stream_start", { process: "Ready" });
    const id = str(started, "session_id");
    assert.equal(started.running, true);
    assert.equal(started.predicate, 'process == "Ready"');
    assert.equal(started.max_seconds, 600);

    const list = await h.json("log_stream_list");
    assert.ok(objs(list, "sessions").some((s) => s.session_id === id && s.running === true));

    await sleep(500);
    const r1 = await h.json("log_stream_read", { session_id: id, collapse: "none" });
    const m1 = messages(r1);
    assert.deepEqual(m1.slice(0, 2), ["starting up", "ExampleApp ready"]);
    assert.equal(num(r1, "unread"), 0);
    assert.equal(r1.more, false);
    assert.equal(num(r1, "delivered"), m1.length);

    await sleep(500);
    const r2 = await h.json("log_stream_read", { session_id: id, collapse: "none" });
    const m2 = messages(r2);
    assert.ok(m2.length > 0, "no new entries between reads");
    assert.ok(m2.every((m) => m.startsWith("heartbeat")), "a read returned an entry twice");
    assert.ok(!m2.some((m) => m1.includes(m)));

    // limit pages through unread entries.
    await sleep(700);
    const r3 = await h.json("log_stream_read", { session_id: id, limit: 1, collapse: "none" });
    assert.equal(num(r3, "returned"), 1);
    assert.equal(r3.more, true);

    const stopped = await h.json("log_stream_stop", { session_id: id, collapse: "none" });
    assert.equal(stopped.running, false);
    assert.equal(stopped.end_reason, "stopped by log_stream_stop");
    assert.equal(num(stopped, "unread"), 0);
    // The stream's last line after SIGINT is still collected.
    assert.equal(messages(stopped).at(-1), "final line after SIGINT");
    assert.equal(num(stopped, "received"), num(stopped, "delivered"));

    assert.match(await h.error("log_stream_read", { session_id: id }), /No recording session/);
    assert.match(await h.error("log_stream_stop", { session_id: id }), /No recording session/);
    const after = await h.json("log_stream_list");
    assert.ok(!objs(after, "sessions").some((s) => s.session_id === id));
  });

  it("log_stream_stop keeps only the newest `limit` unread entries", async () => {
    const s = str(await h.json("log_stream_start", { process: "Burst50" }), "session_id");
    await receivedAtLeast(s, 50);
    const stopped = await h.json("log_stream_stop", { session_id: s, limit: 5, collapse: "none" });
    assert.equal(num(stopped, "returned"), 5);
    assert.equal(num(stopped, "discarded_unread"), 46);
    assert.equal(messages(stopped).at(-1), "final line after SIGINT");
  });

  it("counts dropped entries when the buffer overflows", async () => {
    const s = str(await h.json("log_stream_start", { process: "Burst500", buffer_entries: 100 }), "session_id");
    await receivedAtLeast(s, 500);
    const r = await h.json("log_stream_read", { session_id: s, limit: 5000, collapse: "none" });
    assert.equal(num(r, "received"), 500);
    const dropped = num(r, "dropped");
    assert.ok(dropped > 0, "nothing was dropped");
    assert.equal(num(r, "returned") + dropped, 500);
    // The newest entries are the ones kept.
    assert.equal(messages(r).at(-1), "burst 500");
    await h.json("log_stream_stop", { session_id: s });
  });

  it(
    "keeps at most buffer_entries unread entries",
    async () => {
      const s = str(await h.json("log_stream_start", { process: "Burst150", buffer_entries: 100 }), "session_id");
      try {
        await receivedAtLeast(s, 150);
        const r = await h.json("log_stream_read", { session_id: s, limit: 5000, collapse: "none" });
        assert.equal(num(r, "received"), 150);
        assert.equal(num(r, "returned"), 100);
        assert.equal(num(r, "dropped"), 50);
      } finally {
        await h.call("log_stream_stop", { session_id: s });
      }
    },
  );

  it("a stream that exits by itself ends the session", async () => {
    const started = await h.json("log_stream_start", { process: "Exits" });
    const id = str(started, "session_id");
    await receivedAtLeast(id, 3);
    await sleep(200); // the exit is seen just after the last line
    const r = await h.json("log_stream_read", { session_id: id });
    assert.equal(r.running, false);
    assert.match(str(r, "end_reason"), /log exited \(code 0\)/);
    assert.deepEqual(messages(r), ["last words 1", "last words 2", "last words 3"]);
    await h.json("log_stream_stop", { session_id: id });
  });

  it("reports a stream that fails right away", async () => {
    assert.match(await h.error("log_stream_start", { predicate: "BOGUS" }), /log stream failed: log: Invalid predicate/);
    const list = await h.json("log_stream_list");
    assert.equal(arr(list, "sessions").length, 0, "a failed start left a session behind");
  });

  it("validates its inputs", async () => {
    await h.error("log_stream_start", { max_seconds: 4 });
    await h.error("log_stream_start", { buffer_entries: 99 });
    await h.error("log_stream_read", {});
    await h.error("log_stream_stop", { session_id: "nope", limit: -1 });
    assert.match(await h.error("log_stream_read", { session_id: "nope" }), /No recording session nope/);
    assert.match(await h.error("log_stream_start", { saved_search: "no-such-search" }), /No saved search "no-such-search"/);
  });
});

describe("log_wait", () => {
  it("session mode finds a message that arrived before the call, without consuming it", async () => {
    const id = str(await h.json("log_stream_start", { process: "Ready" }), "session_id");
    await receivedAtLeast(id, 2);
    const r = await h.json("log_wait", { session_id: id, message_contains: "ready", timeout_seconds: 5 });
    assert.equal(r.matched, true);
    assert.equal(r.timed_out, false);
    assert.ok(num(r, "waited_ms") < 1000, "a message already recorded should match at once");
    assert.deepEqual(messages(r, "matches"), ["ExampleApp ready"]);
    assert.deepEqual(messages(r, "context_before"), ["starting up"]);
    // log_stream_read still returns everything.
    const read = await h.json("log_stream_read", { session_id: id, collapse: "none" });
    assert.deepEqual(messages(read).slice(0, 2), ["starting up", "ExampleApp ready"]);
    // Entries already read are not searched again.
    const again = await h.json("log_wait", { session_id: id, message_contains: "ready", timeout_seconds: 0 });
    assert.equal(again.matched, false);
    assert.equal(again.timed_out, true);
    await h.json("log_stream_stop", { session_id: id });
  });

  it("session mode waits for a new arrival and returns the lead-up", async () => {
    const id = str(await h.json("log_stream_start", { process: "Delayed" }), "session_id");
    const r = await h.json("log_wait", { session_id: id, message_contains: "server ready", timeout_seconds: 10 });
    assert.equal(r.matched, true);
    assert.deepEqual(messages(r, "matches"), ["server ready"]);
    assert.ok(messages(r, "context_before").includes("warming up 4"));
    const count = await h.json("log_wait", { session_id: id, message_contains: "heartbeat", count: 2, context_before: 0, timeout_seconds: 10 });
    assert.equal(arr(count, "matches").length, 2);
    assert.deepEqual(arr(count, "context_before"), []);
    await h.json("log_stream_stop", { session_id: id });
  });

  it("session mode times out with matched: false", async () => {
    const id = str(await h.json("log_stream_start", { process: "Ready" }), "session_id");
    const t0 = Date.now();
    const r = await h.json("log_wait", { session_id: id, message_contains: "never-appears", timeout_seconds: 1 });
    assert.equal(r.matched, false);
    assert.equal(r.timed_out, true);
    assert.ok(Date.now() - t0 >= 900);
    assert.ok(num(r, "entries_checked") > 0);
    assert.equal(obj(r, "session").running, true);
    await h.json("log_stream_stop", { session_id: id });
  });

  it("session mode filters by type and level, and warns when details are missing", async () => {
    const id = str(await h.json("log_stream_start", {}), "session_id");
    const errs = await h.json("log_wait", { session_id: id, message_type: ["error"], timeout_seconds: 5 });
    assert.equal(errs.matched, true);
    assert.equal(objs(errs, "matches")[0].type, "Error");
    const thread = await h.json("log_wait", { session_id: id, thread_id: 1, timeout_seconds: 0.5 });
    assert.equal(thread.matched, false);
    assert.match(String(arr(thread, "warnings")[0]), /had no details/);
    await h.json("log_stream_stop", { session_id: id });
  });

  it("session mode returns when the session ends (max_seconds)", async () => {
    const id = str(await h.json("log_stream_start", { process: "Ready", max_seconds: 5 }), "session_id");
    const r = await h.json("log_wait", { session_id: id, message_contains: "never-appears", timeout_seconds: 20 }, 30_000);
    assert.equal(r.matched, false);
    assert.equal(r.timed_out, false);
    assert.equal(r.session_ended, true);
    assert.match(str(r, "end_reason"), /max_seconds \(5s\) reached/);
    const waited = num(r, "waited_ms");
    assert.ok(waited > 3500 && waited < 9000, `waited ${waited} ms`);
    await h.json("log_stream_stop", { session_id: id });
  });

  it("stream mode: scope goes to the stream, the message is matched here, context comes back", async () => {
    const r = await h.json("log_wait", { process: "Delayed", message_contains: "server ready", timeout_seconds: 10 });
    assert.equal(r.matched, true);
    assert.equal(r.predicate, 'process == "Delayed"');
    assert.deepEqual(r.matched_here, { message_contains: "server ready" });
    assert.deepEqual(messages(r, "matches"), ["server ready"]);
    assert.deepEqual(messages(r, "context_before"), ["warming up 1", "warming up 2", "warming up 3", "warming up 4"]);
  });

  it("stream mode without a scope filters on the message itself", async () => {
    const r = await h.json("log_wait", { message_contains: "tick 3", timeout_seconds: 10 });
    assert.equal(r.matched, true);
    assert.equal(r.predicate, 'eventMessage CONTAINS[c] "tick 3"');
    assert.match(str(r, "context_note"), /without a process/);
    assert.deepEqual(messages(r, "matches"), ["tick 3"]);
  });

  it("stream mode times out", async () => {
    const t0 = Date.now();
    const r = await h.json("log_wait", { process: "Ready", message_contains: "never-appears", timeout_seconds: 1 });
    assert.equal(r.matched, false);
    assert.equal(r.timed_out, true);
    assert.ok(Date.now() - t0 >= 900);
  });

  it("stream mode reports a stream that ended or failed", async () => {
    const ended = await h.json("log_wait", { process: "Exits", message_contains: "never", timeout_seconds: 10 });
    assert.equal(ended.matched, false);
    assert.equal(ended.stream_ended, true);
    assert.match(await h.error("log_wait", { process: "Fails", timeout_seconds: 10 }), /Live stream failed \(this Mac\): log: stream broke/);
    assert.match(await h.error("log_wait", { predicate: "BOGUS", timeout_seconds: 5 }), /Invalid predicate/);
  });

  it("rejects bad combinations", async () => {
    const id = str(await h.json("log_stream_start", { process: "Ready" }), "session_id");
    assert.match(await h.error("log_wait", { session_id: id, predicate: 'process == "x"' }), /can't be evaluated here/);
    assert.match(await h.error("log_wait", { session_id: id, simulator: "booted", detail: true }), /simulator, detail can't be set with session_id/);
    assert.match(await h.error("log_wait", { session_id: "nope" }), /No recording session nope/);
    assert.match(await h.error("log_wait", { process: "Ready", timeout_seconds: 0 }), /at least 1 without session_id/);
    await h.error("log_wait", { session_id: id, count: 0 });
    await h.error("log_wait", { session_id: id, timeout_seconds: 601 });
    await h.json("log_stream_stop", { session_id: id });
  });
});

describe("log_summary", () => {
  it("aggregates types, processes, templates and a histogram", async () => {
    const r = await h.call("log_summary", {});
    assert.equal(r.isError, false, r.text);
    const s = parseObject(r.text);
    assert.equal(num(s, "total"), 11);
    assert.equal(s.first, "2026-01-15 09:59:58.000000-0500");
    assert.equal(s.last, "2026-01-15 10:00:30.000000-0500");
    assert.deepEqual(s.by_type, { Default: 8, Error: 2, Fault: 1 });
    assert.equal(num(s, "error_fault"), 3);
    const procs = objs(s, "top_processes");
    assert.deepEqual(procs[0], { name: "OtherDaemon", count: 5, errors: 1 });
    const top = objs(s, "top_messages");
    assert.equal(top[0].template, "Connection reset (code <num>)");
    assert.equal(top[0].count, 4);
    assert.equal(top[0].example, "Connection reset (code 54)");
    assert.ok(objs(s, "top_error_messages").some((t) => t.template === "Timeout after <num>s talking to <ip>"));
    assert.ok(num(s, "bucket_seconds") > 0);
    const hist = objs(s, "histogram");
    assert.ok(hist.length > 0 && hist.length <= 30);
    assert.equal(hist.reduce((n, b) => n + num(b, "count"), 0), 11);
    assert.deepEqual(
      objs(s, "top_subsystem_categories").map((p) => p.name).slice(0, 1),
      ["com.example.daemon / net"],
    );
  });

  it("include_examples false and top", async () => {
    const s = parseObject((await h.call("log_summary", { include_examples: false, top: 1 })).text);
    assert.equal(objs(s, "top_processes").length, 1);
    assert.equal(objs(s, "top_messages")[0].example, undefined);
  });

  it("only errors: no separate error table", async () => {
    const s = parseObject((await h.call("log_summary", { message_type: ["error", "fault"] })).text);
    assert.equal(num(s, "total"), 3);
    assert.equal(s.top_error_messages, undefined);
  });

  it("hints when nothing matched", async () => {
    const s = parseObject((await h.call("log_summary", { process: "Nothing" })).text);
    assert.equal(num(s, "total"), 0);
    assert.match(str(s, "hint"), /Nothing matched/);
    assert.deepEqual(s.histogram, []);
  });

  it("rejects bad arguments and reports log errors", async () => {
    assert.match(await h.error("log_summary", { end: "2026-01-15 10:00:00" }), /`end` needs `start`/);
    assert.match(await h.error("log_summary", { start: "2026-01-15", last: "1m" }), /either `last` or `start`/);
    assert.match(await h.error("log_summary", { archive: "/a.logarchive", simulator: "booted" }), /either `archive` or `simulator`/);
    assert.match(await h.error("log_summary", { predicate: "BOGUS" }), /Invalid predicate/);
    await h.error("log_summary", { top: 0 });
  });
});

describe("log_collect", () => {
  it("collects this Mac's log", async () => {
    const out = path.join(h.dir, "mac.logarchive");
    const r = await h.json("log_collect", { output: out, last: "30m" });
    assert.equal(r.archive, out);
    assert.equal(r.source, "this Mac");
    assert.equal(typeof r.size_bytes, "number");
    assert.ok(existsSync(path.join(out, "Info.plist")));
    const args = lastLog("collect");
    assert.deepEqual(args, ["collect", "--output", out, "--last", "30m"]);
    // Default window
    const out2 = path.join(h.dir, "mac2.logarchive");
    await h.json("log_collect", { output: out2, start: "2026-01-15 10:00:00" });
    assert.deepEqual(lastLog("collect"), ["collect", "--output", out2, "--start", "2026-01-15 10:00:00"]);
  });

  it("reports log's own failure", async () => {
    const out = path.join(h.dir, "mac.logarchive"); // exists now
    assert.match(await h.error("log_collect", { output: out }), /log collect failed: log: .* already exists/);
  });

  it("rejects bad output paths and options", async () => {
    assert.match(await h.error("log_collect", { output: path.join(h.dir, "x.tar") }), /must end with \.logarchive/);
    assert.match(await h.error("log_collect", { output: "rel.logarchive" }), /must be an absolute path/);
    assert.match(await h.error("log_collect", { output: path.join(h.dir, "y.logarchive"), last: "1h", start: "2026-01-15" }), /either `last` or `start`/);
    await h.error("log_collect", { output: path.join(h.dir, "y.logarchive"), last: "boot" });
  });
});

describe("saved searches", () => {
  it("round trip: save, list, use, replace, delete", async () => {
    assert.deepEqual((await h.json("list_saved_searches")).searches, []);
    const saved = await h.json("save_search", { name: "app errors", process: "ExampleApp", message_type: ["error"] });
    assert.deepEqual(saved, { saved: "app errors", replaced: false, predicate: 'process == "ExampleApp" AND (messageType == error)' });
    assert.ok(existsSync(h.savedFile));

    const list = await h.json("list_saved_searches");
    assert.equal(list.file, h.savedFile);
    assert.deepEqual(objs(list, "searches"), [
      { name: "app errors", filters: { process: "ExampleApp", message_type: ["error"] }, predicate: 'process == "ExampleApp" AND (messageType == error)' },
    ]);

    const used = await h.json("log_show", { saved_search: "app errors" });
    assert.equal(used.predicate, 'process == "ExampleApp" AND (messageType == error)');
    assert.deepEqual(messages(used), ["Failed to load image 42 from cache"]);

    // Direct filters win over saved ones; predicates are ANDed.
    const merged = await h.json("log_show", { saved_search: "app errors", message_type: ["fault"] });
    assert.equal(merged.predicate, 'process == "ExampleApp" AND (messageType == fault)');
    await h.json("save_search", { name: "with pred", predicate: 'category == "ui"' });
    const both = await h.json("log_show", { saved_search: "with pred", predicate: 'subsystem == "com.example.app"' });
    assert.equal(both.predicate, '((category == "ui") AND (subsystem == "com.example.app"))');

    // Saved searches work for streams too.
    const s = str(await h.json("log_stream_start", { saved_search: "app errors" }), "session_id");
    assert.equal(argAfter(lastLog("stream"), "--predicate"), 'process == "ExampleApp" AND (messageType == error)');
    await h.json("log_stream_stop", { session_id: s });

    const replaced = await h.json("save_search", { name: "app errors", process: "OtherDaemon" });
    assert.equal(replaced.replaced, true);

    assert.deepEqual(await h.json("delete_saved_search", { name: "app errors" }), { deleted: "app errors" });
    assert.match(await h.error("delete_saved_search", { name: "app errors" }), /No saved search "app errors"/);
    assert.match(await h.error("log_show", { saved_search: "app errors" }), /No saved search "app errors"\. Saved: with pred/);
    await h.json("delete_saved_search", { name: "with pred" });
  });

  it("rejects empty and invalid searches", async () => {
    assert.match(await h.error("save_search", { name: "empty" }), /at least one filter/);
    await h.error("save_search", { name: "", process: "x" });
    await h.error("save_search", { name: "x".repeat(101), process: "x" });
    await h.error("save_search", { name: "bad", message_type: ["loud"] });
  });

  it("reports a corrupt saved-searches file", async () => {
    await fs.mkdir(path.dirname(h.savedFile), { recursive: true });
    await fs.writeFile(h.savedFile, JSON.stringify({ broken: { process: 5 } }));
    assert.match(await h.error("list_saved_searches"), /is not a valid saved-searches file/);
    await fs.writeFile(h.savedFile, "{not json");
    await h.error("list_saved_searches");
    await h.error("save_search", { name: "x", process: "y" });
    await fs.rm(h.savedFile);
  });

  it(
    "does not treat Object.prototype keys as saved searches",
    async () => {
      const e = await h.call("log_show", { saved_search: "constructor" });
      assert.equal(e.isError, true, `saved_search "constructor" was accepted: ${e.text.slice(0, 200)}`);
      const del = await h.call("delete_saved_search", { name: "toString" });
      assert.equal(del.isError, true, "deleting a search that was never saved succeeded");
    },
  );

  it(
    "refuses the name __proto__ rather than silently not saving it",
    async () => {
      const r = await h.call("save_search", { name: "__proto__", process: "ExampleApp" });
      assert.equal(r.isError, true, `save_search "__proto__" was accepted: ${r.text.slice(0, 200)}`);
      const del = await h.call("delete_saved_search", { name: "toString" });
      assert.equal(del.isError, true, "delete_saved_search reported deleting an inherited key");
    },
  );
});

describe("tool input validation", () => {
  it("unknown tool", async () => {
    const r = await h.call("no_such_tool", {});
    assert.equal(r.isError, true);
  });

  it("unknown filter keys are rejected by the shared search schema", async () => {
    const r = await h.call("save_search", { name: "x", proces: "typo" });
    // save_search re-validates with searchSchema (strict).
    assert.equal(r.isError, true, r.text);
  });

  it("errors are plain text, not JSON", async () => {
    const r = await h.call("log_show", { end: "2026-01-15 10:00:00" });
    assert.equal(r.isError, true);
    assert.ok(!isRecord(tryParse(r.text)));
  });
});

function tryParse(t: string): unknown {
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}
