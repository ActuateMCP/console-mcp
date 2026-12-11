/**
 * Regression tests from pre-publication QA of the crash-report tools: empty filters and names,
 * simulator reports in the listing, empty threads, name suggestions, paging past the end,
 * symbolication status (missing file:line, UUID mismatch), and logs_around_crash's exact window,
 * .diag intervals, whole-word 'related' matching and extra filters. All reports and names are synthetic.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { relatedPredicate } from "../src/tools/crashcontext.js";
import { BOOTED_SIM } from "./helpers/constants.js";
import { arr, messages, num, obj, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

const LIVE = process.platform === "darwin" && !process.env.CONSOLE_MCP_SKIP_LIVE;
const APP_UUID = "AAAAAAAA-1111-2222-3333-444444444444";
const OTHER_UUID = "BBBBBBBB-1111-2222-3333-444444444444";

/** A crash report (.ips) with the given threads; image 0 is the app, image 1 a system library. */
function ips(threads: unknown[], extra: Record<string, unknown> = {}): string {
  const header = JSON.stringify({ bug_type: "309", name: "ExampleApp", timestamp: "2026-01-15 10:00:05.00 -0500" });
  const body = {
    captureTime: "2026-01-15 10:00:05.5000 -0500",
    pid: 4242,
    cpuType: "ARM-64",
    procName: "ExampleApp",
    procPath: "/Applications/ExampleApp.app/Contents/MacOS/ExampleApp",
    threads,
    usedImages: [
      { base: 4294967296, size: 16384, uuid: APP_UUID, name: "ExampleApp", path: "/Applications/ExampleApp.app/Contents/MacOS/ExampleApp", arch: "arm64" },
      { base: 6442450944, size: 30000, uuid: "CCCCCCCC-1111-2222-3333-444444444444", name: "libsystem_kernel.dylib", path: "/usr/lib/system/libsystem_kernel.dylib" },
    ],
    ...extra,
  };
  return header + "\n" + JSON.stringify(body, null, 2) + "\n";
}

const NAMED_FRAMES = [
  { imageIndex: 0, imageOffset: 100, symbol: "exampleCrash", symbolLocation: 4 },
  { imageIndex: 0, imageOffset: 200, symbol: "main", symbolLocation: 8 },
];

// dwarfdump reports every .dSYM as a build of the binary it's named after, with OTHER_UUID; anything else goes to the harness's fake.
const XCRUN_WRAPPER = (orig: string) => `#!/bin/sh
if [ "$1" = dwarfdump ]; then
  shift; shift
  for f in "$@"; do n=$(basename "$f" .dSYM); echo "UUID: ${OTHER_UUID} (arm64) $f/Contents/Resources/DWARF/$n"; done
  exit 0
fi
exec '${orig}' "$@"
`;

let h: Harness;

before(async () => {
  h = await startHarness();
  const w = (name: string, body: string) => fs.writeFile(path.join(h.reports, name), body);
  await w("Lines-2026-01-15-100101.ips", ips([{ triggered: true, frames: NAMED_FRAMES }]));
  await w(
    "Threads-2026-01-15-100102.ips",
    ips([{ triggered: true, frames: NAMED_FRAMES }, { frames: [] }, { frames: [] }, { frames: [] }, { name: "worker", frames: [{ imageIndex: 1, imageOffset: 300, symbol: "__workq_kernreturn", symbolLocation: 8 }] }, { frames: [] }]),
  );
  await w(
    "SimJson-2026-01-15-100103.ips",
    ips([{ triggered: true, frames: NAMED_FRAMES }], { coalitionName: `com.apple.CoreSimulator.SimDevice.${BOOTED_SIM}` }),
  );
  await w(
    "SimPath-2026-01-15-100104.ips",
    ips([{ triggered: true, frames: NAMED_FRAMES }], { procPath: `/Users/tester/Library/Developer/CoreSimulator/Devices/${BOOTED_SIM}/data/ExampleApp.app/ExampleApp` }),
  );
  await w(
    "SimDaemon_2026-01-15-100105_test-host.diag",
    [
      "Date/Time:        2026-01-15 10:00:02.500 -0500",
      "End time:         2026-01-15 10:00:04.500 -0500",
      "Command:          exampled",
      "Path:             /Volumes/VOLUME/*/exampled",
      `Resource Coalition: "com.apple.CoreSimulator.SimDevice.${BOOTED_SIM}"(123)`,
      "PID:              4300",
      "Event:            disk writes",
      "",
    ].join("\n"),
  );
  await w(
    "ExampleApp_2026-01-15-100106_test-host.diag",
    [
      "Date/Time:        2026-01-15 10:00:02.500 -0500",
      "End time:         2026-01-15 10:00:04.500 -0500",
      "Command:          ExampleApp",
      "Path:             /Applications/ExampleApp.app/Contents/MacOS/ExampleApp",
      "PID:              4242",
      "Event:            disk writes",
      "",
    ].join("\n"),
  );
});
after(async () => {
  await h.close();
});

describe("list_crash_reports (QA)", () => {
  it("treats process '' as no filter", async () => {
    const all = await h.json("list_crash_reports", { limit: 500 });
    const empty = await h.json("list_crash_reports", { process: "", limit: 500 });
    assert.ok(num(all, "total") > 0);
    assert.equal(num(empty, "total"), num(all, "total"));
  });

  it("marks reports from a simulator's processes with its UDID", async () => {
    const r = await h.json("list_crash_reports", { limit: 500 });
    const sim = new Map(objs(r, "reports").map((x) => [str(x, "name"), x.simulator]));
    for (const name of ["SimJson-2026-01-15-100103.ips", "SimPath-2026-01-15-100104.ips", "SimDaemon_2026-01-15-100105_test-host.diag", "ExampleApp-2026-01-15-120000.crash"]) {
      assert.equal(sim.get(name), BOOTED_SIM, name);
    }
    for (const name of ["Lines-2026-01-15-100101.ips", "ExampleApp-2026-01-15-100005.ips", "ExampleApp_2026-01-15-100106_test-host.diag"]) {
      assert.ok(sim.has(name), name);
      assert.equal(sim.get(name), undefined, name);
    }
  });
});

describe("read_crash_report (QA)", () => {
  it("leaves out threads with no frames and says which", async () => {
    const r = await h.call("read_crash_report", { name: "Threads-2026-01-15-100102.ips" });
    assert.equal(r.isError, false, r.text);
    assert.ok(!/^Thread [1235]:/m.test(r.text), r.text);
    assert.match(r.text, /^Thread 0 Crashed:/m);
    assert.match(r.text, /^Thread 4:: worker$/m);
    assert.match(r.text, /^\(4 threads with no frames not shown: 1-3, 5\)$/m);
  });

  it("suggests the listed name for a wrong case or a path", async () => {
    const lower = await h.error("read_crash_report", { name: "lines-2026-01-15-100101.ips" });
    assert.match(lower, /No report named lines-2026-01-15-100101\.ips\. Did you mean Lines-2026-01-15-100101\.ips\?/);
    const full = await h.error("read_crash_report", { name: path.join(h.reports, "Lines-2026-01-15-100101.ips") });
    assert.match(full, /Did you mean Lines-2026-01-15-100101\.ips\?/);
    const proc = await h.error("read_crash_report", { name: "Lines" });
    assert.match(proc, /Did you mean Lines-2026-01-15-100101\.ips\?/);
    assert.match(await h.error("read_crash_report", { name: "Unrelated.ips" }), /No report named Unrelated\.ips\. list_crash_reports gives the exact names/);
  });

  it("refuses an offset past the end, giving the length", async () => {
    const r = await h.call("read_crash_report", { name: "Lines-2026-01-15-100101.ips", symbolicate: false });
    const len = Number(/\(readable, (\d+) chars/.exec(r.text)?.[1]);
    assert.ok(len > 0, r.text);
    const e = await h.error("read_crash_report", { name: "Lines-2026-01-15-100101.ips", symbolicate: false, offset: len });
    assert.match(e, new RegExp(`offset ${len} is past the end: the readable report is ${len} chars`));
    const raw = await h.call("read_crash_report", { name: "Lines-2026-01-15-100101.ips", format: "raw", offset: 1 });
    assert.equal(raw.isError, false, "an offset inside the report still pages");
  });

  it("rejects empty names and paths", async () => {
    assert.match(await h.error("read_crash_report", { name: "" }), /name must not be empty/);
    assert.match(await h.error("trash_crash_report", { name: "" }), /name must not be empty/);
    assert.match(await h.error("reveal_in_finder", { crash_report: "" }), /crash_report must not be empty/);
    assert.match(await h.error("reveal_in_finder", { log_file: "" }), /log_file must not be empty/);
    assert.match(await h.error("logs_around_crash", { crash_report: "" }), /crash_report must not be empty/);
    assert.match(await h.error("logs_around_crash", { crash_report: "Lines-2026-01-15-100101.ips", archive: "" }), /archive must not be empty/);
    assert.match(await h.error("read_crash_report", { name: "Lines-2026-01-15-100101.ips", dsym_paths: [""] }), /must not be empty/);
  });

  it("always says what symbolication did for a crash report", async () => {
    const done = await h.call("read_crash_report", { name: "ExampleApp-2026-01-15-100005.ips" });
    assert.match(done.text, /^# symbolication: not needed \(every frame has a function name\)$/m);
    const lines = await h.call("read_crash_report", { name: "Lines-2026-01-15-100101.ips" });
    assert.match(lines.text, new RegExp(`^# symbolication: ExampleApp <${APP_UUID}> \\(2 frames\\): function names but no file:line; dsym_paths with the matching \\.dSYM would add them$`, "m"));
    const off = await h.call("read_crash_report", { name: "Lines-2026-01-15-100101.ips", symbolicate: false });
    assert.doesNotMatch(off.text, /symbolication:/);
    const text = await h.call("read_crash_report", { name: "ExampleApp-2026-01-15-120000.crash" });
    assert.doesNotMatch(text.text, /symbolication:/, "not an .ips crash report");
  });

  it("says UUID mismatch (with both UUIDs) for a dSYM of another build", async () => {
    const bin = path.join(h.dir, "bin");
    await fs.rename(path.join(bin, "xcrun"), path.join(bin, "xcrun-orig"));
    await fs.writeFile(path.join(bin, "xcrun"), XCRUN_WRAPPER(path.join(bin, "xcrun-orig")));
    await fs.chmod(path.join(bin, "xcrun"), 0o755);
    try {
      const dsym = path.join(h.dir, "ExampleApp.dSYM");
      const other = path.join(h.dir, "OtherLib.dSYM");
      await fs.mkdir(dsym);
      await fs.mkdir(other);
      const r = await h.call("read_crash_report", { name: "Lines-2026-01-15-100101.ips", dsym_paths: [dsym] });
      assert.match(r.text, new RegExp(`# symbolication: UUID mismatch for ExampleApp: the report's is ${APP_UUID}, but dsym_paths has .*ExampleApp\\.dSYM <${OTHER_UUID}> \\(another build\\)`));
      assert.doesNotMatch(r.text, /no dSYM found|no image in this report/);
      const o = await h.call("read_crash_report", { name: "Lines-2026-01-15-100101.ips", dsym_paths: [other] });
      assert.match(o.text, new RegExp(`no image in this report matches the dSYMs in dsym_paths \\(.*OtherLib\\.dSYM <${OTHER_UUID}>\\)`));
    } finally {
      await fs.rename(path.join(bin, "xcrun-orig"), path.join(bin, "xcrun"));
    }
  });
});

describe("logs_around_crash (QA)", () => {
  it("keeps only entries inside the exact window, not the whole seconds log was asked for", async () => {
    const r = await h.json("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-100005.ips", scope: "all", before_seconds: 0, after_seconds: 0 });
    assert.deepEqual(r.window, { start: "2026-01-15 10:00:05.500-0500", end: "2026-01-15 10:00:05.500-0500", before_seconds: 0, after_seconds: 0 });
    const args = h.calls("log").filter((a) => a[0] === "show").at(-2) ?? [];
    assert.equal(args[args.indexOf("--start") + 1], "2026-01-15 10:00:05-0500", "the query itself is whole seconds");
    assert.equal(args[args.indexOf("--end") + 1], "2026-01-15 10:00:06-0500");
    assert.equal(num(r, "total_matched"), 0, "10:00:05.000 and 10:00:05.200 are before the crash instant");
    assert.deepEqual(arr(r, "entries"), []);

    const one = await h.json("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-100005.ips", scope: "all", before_seconds: 0, after_seconds: 1, collapse: "none" });
    assert.deepEqual(messages(one), ["ExampleApp launched (build 12)"]);
    assert.equal(num(one, "crash_index"), 0);
    assert.equal(num(one, "after_crash_matched"), 1);
  });

  it("reads a .diag report's whole interval, splitting at its end", async () => {
    const r = await h.json("logs_around_crash", { crash_report: "ExampleApp_2026-01-15-100106_test-host.diag", before_seconds: 0, after_seconds: 1, collapse: "none" });
    assert.deepEqual(r.window, { start: "2026-01-15 10:00:02.500-0500", end: "2026-01-15 10:00:05.500-0500", before_seconds: 0, after_seconds: 1 });
    assert.deepEqual(messages(r), ["Failed to load image 42 from cache", "Unexpected nil in ExampleView"]);
    assert.equal(num(r, "crash_index"), 1);
    assert.ok(arr(r, "notes").some((n) => /covers .* to .*; the window spans all of it/.test(String(n))));
  });

  it("finds a .diag's simulator from its Resource Coalition", async () => {
    const r = await h.json("logs_around_crash", { crash_report: "SimDaemon_2026-01-15-100105_test-host.diag" });
    assert.equal(r.source, `simulator ${BOOTED_SIM}`);
    assert.equal(obj(r, "crash").coalition, `com.apple.CoreSimulator.SimDevice.${BOOTED_SIM}`);
  });

  it("narrows with subsystem, message_contains and exclude", async () => {
    const base = { crash_report: "ExampleApp-2026-01-15-100005.ips", scope: "all", collapse: "none" };
    const sub = await h.json("logs_around_crash", { ...base, subsystem: "com.example.launcher" });
    assert.equal(sub.predicate, 'subsystem == "com.example.launcher"');
    assert.deepEqual(messages(sub), ["Service com.example.ExampleApp (ExampleApp) exited due to SIGSEGV", "Service ExampleApp spawned with pid 4250"]);
    assert.equal(num(sub, "crash_index"), 1);
    const msg = await h.json("logs_around_crash", { ...base, message_contains: "spawned" });
    assert.deepEqual(messages(msg), ["Service ExampleApp spawned with pid 4250"]);
    const ex = await h.json("logs_around_crash", { ...base, exclude: { process: ["OtherDaemon", "ExampleApp"] } });
    assert.ok(messages(ex).length > 0);
    assert.ok(objs(ex, "entries").every((e) => e.process === "ExampleLauncher"), JSON.stringify(ex.entries));
    // A busy archive (so the log clearly covers the crash time) with nothing in that subsystem.
    const archive = path.join(h.dir, "busy.logarchive");
    await fs.mkdir(archive);
    const lines = Array.from({ length: 150 }, (_, i) =>
      JSON.stringify({
        timestamp: `2026-01-15 10:00:05.${String(i * 6).padStart(3, "0")}000-0500`,
        messageType: "Default",
        processImagePath: "/usr/libexec/OtherDaemon",
        processID: 77,
        subsystem: "com.example.daemon",
        eventMessage: `unrelated ${i}`,
      }),
    );
    await fs.writeFile(path.join(archive, "entries.ndjson"), lines.join("\n") + "\n");
    const none = await h.json("logs_around_crash", { ...base, archive, subsystem: "com.example.none" });
    assert.equal(num(none, "total_matched"), 0);
    assert.ok(arr(none, "notes").some((n) => /Loosen subsystem, message_contains or exclude/.test(String(n))), JSON.stringify(none.notes));
    const empty = await h.json("logs_around_crash", { ...base, subsystem: "", message_contains: "" });
    assert.equal(empty.predicate, null, "empty filters are no filter");
  });

  it("says how symbolication went", async () => {
    const r = await h.json("logs_around_crash", { crash_report: "Lines-2026-01-15-100101.ips" });
    assert.match(str(r, "symbolication"), /^ExampleApp <.*> \(2 frames\): function names but no file:line/);
    const text = await h.json("logs_around_crash", { crash_report: "ExampleApp_2026-01-15-100106_test-host.diag" });
    assert.ok(!("symbolication" in text), "not an .ips crash report");
  });
});

describe("scope 'related' matches the process name as a word", () => {
  /** The ICU pattern in a related predicate, as a JavaScript RegExp ((?s) becomes the s flag; [c] the i flag). */
  function pattern(pred: string): RegExp {
    const m = /MATCHES\[c\] "((?:[^"\\]|\\.)*)"/.exec(pred);
    assert.ok(m, pred);
    const icu = m[1].replace(/\\(.)/g, "$1");
    assert.ok(icu.startsWith("(?s)"), icu);
    return new RegExp(`^${icu.slice(4)}$`, "si");
  }

  it("doesn't match the name inside a longer word, and escapes regex characters", () => {
    const fi = pattern(relatedPredicate("fi"));
    assert.ok(fi.test("fi exited"));
    assert.ok(fi.test("Service FI (pid 12) exited"));
    assert.ok(fi.test("first line\nthen fi crashed"));
    assert.ok(!fi.test("finished loading"));
    assert.ok(!fi.test("wifi down"));
    const odd = pattern(relatedPredicate("a.b (c)+"));
    assert.ok(odd.test("launch of a.b (c)+ failed"));
    assert.ok(!odd.test("launch of aXb (c)+ failed"));
    assert.match(relatedPredicate('x"y'), /process == "x\\"y" OR \(eventMessage CONTAINS\[c\] "x\\"y" AND eventMessage MATCHES\[c\] /);
  });

  it("is a predicate the real log accepts", { skip: LIVE ? false : "needs macOS, and CONSOLE_MCP_SKIP_LIVE unset" }, async () => {
    for (const name of ["fi", "a.b (c)+[x]{2}|y\\z", 'q"uote']) {
      const out = await new Promise<string>((resolve, reject) =>
        execFile(
          "/usr/bin/log",
          ["show", "--last", "1s", "--style", "ndjson", "--predicate", relatedPredicate(name)],
          { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 },
          (err, stdout, stderr) => (err ? reject(new Error(`${name}: ${stderr || err.message}`)) : resolve(stdout)),
        ),
      );
      assert.match(out, /"finished"\s*:\s*1|\{"count"/, name);
    }
  });
});
