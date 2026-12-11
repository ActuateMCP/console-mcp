/**
 * Regression tests for logs_around_crash: CRLF text reports, scope errors that point at scopes
 * that can't work, and the empty-result note not suggesting the scope already in use.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { arr, obj } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

let h: Harness;

const CRLF_REPORT = [
  "Process:               ExampleApp [4246]",
  "Path:                  /Applications/ExampleApp.app/Contents/MacOS/ExampleApp",
  "Date/Time:             2026-01-15 10:00:05.500 -0500",
  "",
  "Exception Type:        EXC_CRASH (SIGABRT)",
  "",
  "Thread 0 Crashed:: Dispatch queue: com.apple.main-thread",
  "0   ExampleApp                    \t       0x100001234 main + 12",
  "",
].join("\r\n");

before(async () => {
  h = await startHarness();
  await fs.writeFile(path.join(h.reports, "ExampleApp-2026-01-15-100099.crash"), CRLF_REPORT);
});
after(async () => {
  await h.close();
});

describe("logs_around_crash regressions", () => {
  it("reads a text report with CRLF line endings", async () => {
    const r = await h.json("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-100099.crash", collapse: "none" });
    const crash = obj(r, "crash");
    assert.equal(crash.process, "ExampleApp");
    assert.equal(crash.pid, 4246);
    assert.equal(crash.time, "2026-01-15 10:00:05.500 -0500");
    assert.equal(crash.exception_type, "EXC_CRASH (SIGABRT)");
    assert.equal(crash.crashed_thread, "Thread 0 Crashed: Dispatch queue: com.apple.main-thread");
    assert.deepEqual(r.window, { start: "2026-01-15 09:59:05.500-0500", end: "2026-01-15 10:00:10.500-0500", before_seconds: 60, after_seconds: 5 });
  });

  it("doesn't point a report with no process and no pid at scopes that need one", async () => {
    for (const scope of ["pid", "related"]) {
      const e = await h.error("logs_around_crash", { crash_report: "Stackshot-2026-01-15-090000.ips", scope });
      assert.match(e, /scope 'all'/, e);
      assert.doesNotMatch(e, /scope 'process'|scope 'pid'/, e);
    }
  });

  it("doesn't suggest scope 'related' when that was the scope used", async () => {
    // An archive full of another process's lines around the crash, none naming ExampleApp.
    const archive = path.join(h.dir, "busy.logarchive");
    await fs.mkdir(archive);
    const lines: string[] = [];
    for (let i = 0; i < 150; i++) {
      const ms = String(i * 6).padStart(3, "0");
      lines.push(
        JSON.stringify({
          timestamp: `2026-01-15 10:00:05.${ms}000-0500`,
          messageType: "Default",
          processImagePath: "/usr/libexec/OtherDaemon",
          processID: 77,
          eventMessage: `unrelated ${i}`,
        }),
      );
    }
    await fs.writeFile(path.join(archive, "entries.ndjson"), lines.join("\n") + "\n");
    const r = await h.json("logs_around_crash", { crash_report: "ExampleApp-2026-01-15-100005.ips", scope: "related", archive });
    assert.equal(r.total_matched, 0);
    const notes = arr(r, "notes").map(String);
    assert.ok(notes.some((n) => /does cover the crash time, but nothing matched/.test(n)), notes.join(" | "));
    assert.ok(!notes.some((n) => /try scope 'related'/.test(n)), notes.join(" | "));
  });
});
