/**
 * End-to-end tests over MCP for log files, crash reports (incl. Trash and Reveal error paths) and logs_around_crash.
 * Every folder is a temp folder; HOME is a temp folder too, so trash_crash_report moves into a temp ~/.Trash.
 */
import assert from "node:assert/strict";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { BOOTED_SIM, DEVICE_NAME, SHUTDOWN_SIM } from "./helpers/constants.js";
import { arr, messages, num, obj, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";
import { localStamp } from "../src/core/time.js";

let h: Harness;
let root1: string;
let root2: string;
const BIG_LINES = Array.from({ length: 200 }, (_, i) => `line ${String(i + 1).padStart(3, "0")} ${i % 10 === 0 ? "ERROR something failed" : "ok"}`);

before(async () => {
  h = await startHarness();
  [root1, root2] = h.logRoots;
  const w = async (p: string, data: string | Buffer, mtime?: Date) => {
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, data);
    if (mtime) await fs.utimes(p, mtime, mtime);
  };
  await w(path.join(root1, "ExampleApp", "app.log"), "started\nERROR: first\nok\nerror: second\n", new Date("2026-01-15T10:00:00Z"));
  await w(path.join(root1, "big.log"), BIG_LINES.join("\n") + "\n", new Date("2026-01-15T12:00:00Z"));
  await w(path.join(root1, "sub", "deeper", "nested.log"), "nested line\n", new Date("2026-01-14T00:00:00Z"));
  await w(path.join(root2, "install.log"), "installer ran\n", new Date("2026-01-15T11:00:00Z"));
  await w(path.join(root2, "old.log.0.gz"), gzipSync(Buffer.from("gz line 1\ngz ERROR line 2\ngz line 3\n")), new Date("2026-01-01T00:00:00Z"));
  const older = new Date("2025-12-01T00:00:00Z");
  await w(path.join(root2, "fake.gz"), "this is not gzip data\n", older);
  await w(path.join(root2, "binary.asl"), Buffer.from([0x41, 0x53, 0x4c, 0x00, 0x01, 0x02]), older);
  await w(path.join(root2, "DiagnosticReports", "Hidden.ips"), "{}\n");
  await w(path.join(h.outside, "secret.log"), "outside the log roots\n");
  await fs.symlink(path.join(h.outside, "secret.log"), path.join(root1, "escape.log"));
  await fs.symlink(path.join(root1, "big.log"), path.join(root2, "alias.log"));
});
after(async () => {
  await h.close();
});

async function readText(args: Record<string, unknown>): Promise<string> {
  const r = await h.call("read_log_file", args);
  assert.equal(r.isError, false, r.text);
  return r.text;
}

describe("list_log_files", () => {
  it("lists regular files under every root, newest first, skipping DiagnosticReports and symlinks", async () => {
    const r = await h.json("list_log_files", {});
    assert.deepEqual(r.searched, h.logRoots);
    const files = objs(r, "files").map((f) => str(f, "path"));
    assert.equal(files[0], path.join(root1, "big.log"));
    for (const want of ["ExampleApp/app.log", "sub/deeper/nested.log"]) assert.ok(files.includes(path.join(root1, want)), want);
    assert.ok(files.includes(path.join(root2, "old.log.0.gz")));
    assert.ok(!files.some((f) => f.includes("DiagnosticReports")));
    assert.ok(!files.some((f) => f.endsWith("escape.log") || f.endsWith("alias.log")), "symlinks should not be listed");
    const big = objs(r, "files")[0];
    assert.equal(num(big, "size"), BIG_LINES.join("\n").length + 1);
    assert.equal(big.modified, localStamp(Date.parse("2026-01-15T12:00:00.000Z")));
  });

  it("filters by path and limits", async () => {
    const r = await h.json("list_log_files", { path_contains: "EXAMPLEAPP" });
    assert.deepEqual(objs(r, "files").map((f) => f.path), [path.join(root1, "ExampleApp", "app.log")]);
    const lim = await h.json("list_log_files", { limit: 2 });
    assert.equal(num(lim, "returned"), 2);
    assert.ok(num(lim, "total") > 2);
    await h.error("list_log_files", { limit: 0 });
  });
});

describe("read_log_file", () => {
  const big = () => path.join(root1, "big.log");

  it("reads the tail by default", async () => {
    const t = await readText({ path: big(), max_bytes: 1000 });
    const total = BIG_LINES.join("\n").length + 1;
    assert.ok(t.startsWith(`# ${big()} (${total} bytes, showing bytes ${total - 1000}–${total}; previous: offset ${total - 2000})`), t.slice(0, 200));
    assert.ok(t.endsWith("line 200 ok\n"));
  });

  it("pages from an offset", async () => {
    const t = await readText({ path: big(), offset: 0, max_bytes: 1000 });
    assert.match(t, /showing bytes 0–1000; next: offset 1000\)/);
    assert.ok(t.includes("\n\nline 001 ERROR something failed\nline 002 ok"));
    assert.match(await h.error("read_log_file", { path: big(), offset: 10_000_000 }), /offset 10000000 is past the end of the file \(\d+ bytes\)/);
  });

  it("greps with `contains`, keeping the last max_lines matches", async () => {
    const r = await h.json("read_log_file", { path: big(), contains: "error", max_lines: 3 });
    assert.equal(num(r, "lines"), 200);
    assert.equal(num(r, "total_matches"), 20);
    assert.deepEqual(objs(r, "matches").map((m) => m.line), [171, 181, 191]);
    const app = await h.json("read_log_file", { path: path.join(root1, "ExampleApp", "app.log"), contains: "ERROR" });
    assert.deepEqual(objs(app, "matches"), [
      { line: 2, text: "ERROR: first" },
      { line: 4, text: "error: second" },
    ]);
  });

  it("reads .gz files decompressed, whole or grepped", async () => {
    const gz = path.join(root2, "old.log.0.gz");
    const t = await readText({ path: gz });
    assert.match(t, /\(36 bytes uncompressed, showing bytes 0–36\)/);
    assert.ok(t.endsWith("gz line 1\ngz ERROR line 2\ngz line 3\n"));
    const r = await h.json("read_log_file", { path: gz, contains: "error" });
    assert.deepEqual(objs(r, "matches"), [{ line: 2, text: "gz ERROR line 2" }]);
  });

  it("reports a .gz file that isn't gzip", async () => {
    await h.error("read_log_file", { path: path.join(root2, "fake.gz") });
    await h.error("read_log_file", { path: path.join(root2, "fake.gz"), contains: "x" });
  });

  it("refuses binary files", async () => {
    assert.match(await h.error("read_log_file", { path: path.join(root2, "binary.asl") }), /is a binary file/);
  });

  it("follows a symlink that stays inside the roots", async () => {
    const t = await readText({ path: path.join(root2, "alias.log"), max_bytes: 1000 });
    assert.ok(t.startsWith(`# ${big()} (`), "should report the real path");
  });

  it("refuses symlink escapes, `..`, outside and relative paths", async () => {
    assert.match(await h.error("read_log_file", { path: path.join(root1, "escape.log") }), /Not inside a log folder/);
    assert.match(await h.error("read_log_file", { path: `${root1}/sub/../../outside/secret.log` }), /Not inside a log folder/);
    assert.match(await h.error("read_log_file", { path: path.join(h.outside, "secret.log") }), /Not inside a log folder/);
    assert.match(await h.error("read_log_file", { path: "/etc/hosts" }), /Not inside a log folder/);
    // A sibling folder whose name starts with a root's name is not inside it.
    await fs.mkdir(root1 + "-evil", { recursive: true });
    await fs.writeFile(path.join(root1 + "-evil", "x.log"), "x\n");
    assert.match(await h.error("read_log_file", { path: path.join(root1 + "-evil", "x.log") }), /Not inside a log folder/);
    assert.match(await h.error("read_log_file", { path: "big.log" }), /path must be absolute/);
    assert.match(await h.error("read_log_file", { path: "~/definitely-not-there.log" }), /No such log file/);
    assert.match(await h.error("read_log_file", { path: path.join(root1, "missing.log") }), /No such log file/);
    assert.match(await h.error("read_log_file", { path: path.join(root1, "sub") }), /Not a file/);
    assert.match(await h.error("read_log_file", { path: root1 }), /Not inside a log folder/);
  });

  it("validates its inputs", async () => {
    await h.error("read_log_file", {});
    await h.error("read_log_file", { path: big(), max_bytes: 999 });
    await h.error("read_log_file", { path: big(), offset: -1 });
    await h.error("read_log_file", { path: big(), contains: "x", max_lines: 0 });
  });
});

describe("crash reports", () => {
  it("lists reports newest first, with a name filter", async () => {
    // Give the fixtures distinct mtimes.
    const order = [
      "Stackshot-2026-01-15-090000.ips",
      "ExampleApp-2026-01-15-100005.ips",
      "ExampleApp_2026-01-15-110000.diag",
      "ExampleApp-2026-01-15-120000.crash",
      "ExampleApp-2026-01-15-130000.crash",
      "Garbage.ips",
    ];
    for (const [i, name] of order.entries()) {
      const t = new Date(Date.UTC(2026, 0, 15, 9 + i));
      await fs.utimes(path.join(h.reports, name), t, t);
    }
    await fs.mkdir(path.join(h.reports, "Retired"), { recursive: true });
    const r = await h.json("list_crash_reports", {});
    assert.deepEqual(r.searched, [h.reports]);
    assert.deepEqual(objs(r, "reports").map((x) => x.name), [...order].reverse());
    assert.equal(objs(r, "reports")[0].dir, h.reports);
    const f = await h.json("list_crash_reports", { name_contains: "crash", limit: 1 });
    assert.equal(num(f, "total"), 2);
    assert.deepEqual(objs(f, "reports").map((x) => x.name), ["ExampleApp-2026-01-15-130000.crash"]);
  });

  it("reads a .ips crash in the readable layout", async () => {
    const r = await h.call("read_crash_report", { name: "ExampleApp-2026-01-15-100005.ips" });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /^# ExampleApp-2026-01-15-100005\.ips \(readable, \d+ chars, showing 0–\d+\)\n# symbolication: not needed \(every frame has a function name\)\n\n/);
    assert.ok(r.text.includes("Process:               ExampleApp [4242]"));
    assert.ok(r.text.includes("Thread 0 Crashed:: Dispatch queue: com.apple.main-thread"));
    assert.ok(r.text.includes("# symbolication: not needed"), "says nothing needed symbolicating");
  });

  it("reads raw, and pages long reports", async () => {
    const raw = await h.call("read_crash_report", { name: "ExampleApp-2026-01-15-100005.ips", format: "raw" });
    const file = await fs.readFile(path.join(h.reports, "ExampleApp-2026-01-15-100005.ips"), "utf8");
    assert.ok(raw.text.startsWith(`# ExampleApp-2026-01-15-100005.ips (raw, ${file.length} chars, showing 0–${file.length})\n\n`));
    assert.ok(raw.text.endsWith(file));
    const p1 = await h.call("read_crash_report", { name: "ExampleApp-2026-01-15-100005.ips", max_chars: 1000, symbolicate: false });
    assert.match(p1.text, /showing 0–1000, next offset 1000\)/);
    const p2 = await h.call("read_crash_report", { name: "ExampleApp-2026-01-15-100005.ips", max_chars: 1000, offset: 1000, symbolicate: false });
    assert.match(p2.text, /showing 1000–2000, next offset 2000\)/);
  });

  it("explains reports it can't lay out", async () => {
    const stack = await h.call("read_crash_report", { name: "Stackshot-2026-01-15-090000.ips" });
    assert.match(stack.text, /^# Stackshot-2026-01-15-090000\.ips \(raw, .*\n# note: No readable layout exists for bug_type 288/);
    const crash = await h.call("read_crash_report", { name: "ExampleApp-2026-01-15-120000.crash" });
    assert.match(crash.text, /# note: Not a JSON \.ips report/);
    assert.ok(crash.text.includes("Exception Type:        EXC_CRASH (SIGABRT)"));
  });

  it("refuses names that aren't listed (no path traversal)", async () => {
    for (const name of ["../outside/secret.log", "/etc/hosts", `${h.reports}/Garbage.ips`, "Retired", "nope.ips"]) {
      assert.match(await h.error("read_crash_report", { name }), /No report named/, name);
    }
    assert.match(await h.error("read_crash_report", { name: "" }), /name must not be empty/);
    await h.error("read_crash_report", { name: "Garbage.ips", format: "pretty" });
    await h.error("read_crash_report", { name: "Garbage.ips", max_chars: 10 });
  });

  it("trash_crash_report moves into (temp) ~/.Trash and never overwrites", async () => {
    await fs.writeFile(path.join(h.reports, "Trashable.ips"), "first\n");
    const r1 = await h.json("trash_crash_report", { name: "Trashable.ips" });
    assert.deepEqual(r1, { moved: path.join(h.reports, "Trashable.ips"), to: path.join(h.trash, "Trashable.ips") });
    assert.ok(!existsSync(path.join(h.reports, "Trashable.ips")));
    await fs.writeFile(path.join(h.reports, "Trashable.ips"), "second\n");
    const r2 = await h.json("trash_crash_report", { name: "Trashable.ips" });
    assert.equal(r2.to, path.join(h.trash, "Trashable 2.ips"));
    assert.equal(await fs.readFile(path.join(h.trash, "Trashable.ips"), "utf8"), "first\n");
    assert.equal(await fs.readFile(path.join(h.trash, "Trashable 2.ips"), "utf8"), "second\n");
    assert.match(await h.error("trash_crash_report", { name: "Trashable.ips" }), /No report named Trashable\.ips/);
    assert.match(await h.error("trash_crash_report", { name: "../reports/Garbage.ips" }), /No report named/);
  });

  it("reveal_in_finder error paths (the success path would open Finder, so it isn't run)", async () => {
    assert.match(await h.error("reveal_in_finder", {}), /exactly one of crash_report or log_file/);
    assert.match(
      await h.error("reveal_in_finder", { crash_report: "Garbage.ips", log_file: path.join(root1, "big.log") }),
      /exactly one of crash_report or log_file/,
    );
    assert.match(await h.error("reveal_in_finder", { crash_report: "nope.ips" }), /No report named nope\.ips/);
    assert.match(await h.error("reveal_in_finder", { log_file: path.join(h.outside, "secret.log") }), /Not inside a log folder/);
    assert.match(await h.error("reveal_in_finder", { log_file: path.join(root1, "escape.log") }), /Not inside a log folder/);
    assert.match(await h.error("reveal_in_finder", { log_file: "relative.log" }), /path must be absolute/);
  });
});

describe("logs_around_crash", () => {
  it("returns the crashed process's log before and after the crash", async () => {
    const r = await h.json("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-100005.ips", collapse: "none" });
    assert.equal(r.report, path.join(h.reports, "ExampleApp-2026-01-15-100005.ips"));
    const crash = obj(r, "crash");
    assert.equal(crash.process, "ExampleApp");
    assert.equal(crash.pid, 4242);
    assert.equal(crash.time, "2026-01-15 10:00:05.5000 -0500");
    assert.equal(crash.exception_type, "EXC_BAD_ACCESS (SIGSEGV)");
    assert.equal(crash.crashed_thread, "Thread 0 Crashed: Dispatch queue: com.apple.main-thread");
    assert.equal(arr(crash, "crashed_thread_top_frames").length, 3);
    assert.equal(crash.bug_type, "309");
    assert.equal(r.source, "this Mac");
    assert.deepEqual(r.window, { start: "2026-01-15 09:59:05.500-0500", end: "2026-01-15 10:00:10.500-0500", before_seconds: 60, after_seconds: 5 });
    assert.equal(r.scope, "process");
    assert.equal(r.predicate, 'process == "ExampleApp"');
    assert.deepEqual(messages(r), [
      "ExampleApp launched (build 12)",
      "loading view 0x7fa1c0012345",
      "Failed to load image 42 from cache",
      "Unexpected nil in ExampleView",
      "ExampleApp launched (build 12)",
    ]);
    assert.equal(num(r, "crash_index"), 4);
    assert.equal(num(r, "before_crash_matched"), 4);
    assert.equal(num(r, "after_crash_matched"), 1);
    const args = h.calls("log").filter((a) => a[0] === "show").at(-1) ?? [];
    assert.ok(args.includes("--info"), "default level is info");
  });

  it("scope pid, related and all", async () => {
    const pid = await h.json("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-100005.ips", scope: "pid" });
    assert.equal(pid.predicate, "processID == 4242");
    assert.equal(num(pid, "crash_index"), arr(pid, "entries").length);

    const related = await h.json("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-100005.ips", scope: "related" });
    assert.equal(
      related.predicate,
      '(process == "ExampleApp" OR (eventMessage CONTAINS[c] "ExampleApp" AND eventMessage MATCHES[c] "(?s).*(?<!\\\\w)ExampleApp(?!\\\\w).*"))',
    );
    const ri = num(related, "crash_index");
    assert.ok(messages(related).slice(0, ri).includes("Service com.example.ExampleApp (ExampleApp) exited due to SIGSEGV"));
    assert.ok(messages(related).slice(ri).includes("Service ExampleApp spawned with pid 4250"));

    const all = await h.json("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-100005.ips", scope: "all", message_type: ["error", "fault"] });
    assert.equal(all.predicate, "(messageType == error OR messageType == fault)");
    assert.deepEqual(messages(all), ["Failed to load image 42 from cache", "Unexpected nil in ExampleView"]);
    assert.equal(num(all, "crash_index"), 2);
  });

  it("keeps the entries closest to the crash under a small limit", async () => {
    const r = await h.json("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-100005.ips", scope: "related", limit: 5, collapse: "none" });
    assert.equal(arr(r, "entries").length, 5);
    const ci = num(r, "crash_index");
    assert.ok(ci <= 4, "at least one after-crash entry");
    assert.equal(messages(r)[ci - 1], "Service com.example.ExampleApp (ExampleApp) exited due to SIGSEGV");
    assert.ok(arr(r, "notes").some((n) => /earlier before-crash entries left out/.test(String(n))));
  });

  it("explains an empty window (the log has rotated out)", async () => {
    const r = await h.json("logs_around_crash", { crash_report: "ExampleApp_2026-01-15-110000.diag" });
    const crash = obj(r, "crash");
    assert.equal(crash.event, "disk writes");
    assert.equal(crash.end_time, "2026-01-15 11:02:00.000 -0500");
    assert.equal(num(r, "total_matched"), 0);
    assert.match(String(arr(r, "notes")[0]), /no entries at all within 5 s of the crash/);
  });

  it("reads a simulator crash from that simulator's log", async () => {
    const r = await h.json("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-120000.crash" });
    assert.equal(r.source, `simulator ${BOOTED_SIM}`);
    assert.equal(obj(r, "crash").simulator, BOOTED_SIM);
    const spawn = h.calls("xcrun").filter((a) => a[1] === "spawn").at(-1) ?? [];
    assert.deepEqual(spawn.slice(0, 5), ["simctl", "spawn", BOOTED_SIM, "log", "show"]);
  });

  it("says when the crash's simulator isn't booted", async () => {
    const e = await h.error("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-130000.crash" });
    assert.match(e, new RegExp(`This crash happened in simulator ${SHUTDOWN_SIM}, whose log can only be read while it is booted`));
  });

  it("reads an archive instead, for Mac and device reports", async () => {
    const archive = path.join(h.dir, "crash.logarchive");
    await fs.mkdir(archive);
    await fs.writeFile(
      path.join(archive, "entries.ndjson"),
      JSON.stringify({ timestamp: "2026-01-15 10:00:04.000000-0500", messageType: "Error", processImagePath: "/x/ExampleApp", processID: 4242, eventMessage: "archived line" }) + "\n",
    );
    const mac = await h.json("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-100005.ips", archive });
    assert.equal(mac.source, archive);
    assert.deepEqual(messages(mac), ["archived line"]);
    assert.equal(num(mac, "crash_index"), 1);

    const dev = await h.json("logs_around_crash", { device: DEVICE_NAME, device_report: "ExampleApp-2026-01-15-100005.ips", archive });
    assert.equal(dev.report, `${DEVICE_NAME}: ExampleApp-2026-01-15-100005.ips`);
    assert.deepEqual(messages(dev), ["archived line"]);
  });

  it("rejects bad input", async () => {
    assert.match(await h.error("logs_around_crash", {}), /Give `crash_report`/);
    assert.match(await h.error("logs_around_crash", { crash_report: "Garbage.ips", device: DEVICE_NAME }), /not both/);
    assert.match(await h.error("logs_around_crash", { device: DEVICE_NAME }), /needs both `device` and `device_report`/);
    assert.match(await h.error("logs_around_crash", { device: DEVICE_NAME, device_report: "x.ips" }), /only be read from a \.logarchive\. First run log_collect/);
    assert.match(await h.error("logs_around_crash", { crash_report: "Garbage.ips", archive: "rel.logarchive" }), /archive must be an absolute path/);
    assert.match(await h.error("logs_around_crash", { crash_report: "Garbage.ips", archive: path.join(h.dir, "none.logarchive") }), /No \.logarchive at/);
    assert.match(await h.error("logs_around_crash", { crash_report: "nope.ips" }), /No report named nope\.ips/);
    assert.match(await h.error("logs_around_crash", { crash_report: "Garbage.ips" }), /no crash time/);
    await h.error("logs_around_crash", { crash_report: "Garbage.ips", before_seconds: 3601 });
    await h.error("logs_around_crash", { crash_report: "Garbage.ips", scope: "everything" });
  });
});
