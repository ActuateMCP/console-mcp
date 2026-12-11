/**
 * Regression tests for logs_around_crash on crashes from inside a simulator that the process path alone
 * doesn't give away: the simulator's own system daemons (tccd, routined, ...) run from the simulator
 * runtime, and only the coalition ("com.apple.CoreSimulator.SimDevice.<UDID>") says which simulator.
 * Such a crash must never be looked up in this Mac's log, where a same-named Mac process lives.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { BOOTED_SIM, SHUTDOWN_SIM } from "./helpers/constants.js";
import { obj, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

let h: Harness;

/** A synthetic .ips for a simulator daemon killed at shutdown. */
function ips(procPath: string, coalition: string | undefined): string {
  const header = { app_name: "exampled", timestamp: "2026-01-15 10:00:05.00 -0500", bug_type: "309", name: "exampled" };
  const body: Record<string, unknown> = {
    captureTime: "2026-01-15 10:00:05.5000 -0500",
    pid: 5151,
    procName: "exampled",
    procPath,
    procLaunch: "2026-01-15 09:59:00.0000 -0500",
    exception: { type: "EXC_CRASH", signal: "SIGKILL" },
    termination: { namespace: "LIBXPC", code: 4, indicator: "XPC_EXIT_REASON_SIGTERM_TIMEOUT" },
    threads: [],
    usedImages: [],
  };
  if (coalition !== undefined) [body.coalitionName, body.coalitionID] = [coalition, 900];
  return JSON.stringify(header) + "\n" + JSON.stringify(body, null, 2) + "\n";
}

const RUNTIME_DAEMON = "/Volumes/VOLUME/*/Example.framework/Support/exampled";

const TEXT_REPORT = [
  "Process:               exampled [5152]",
  `Path:                  ${RUNTIME_DAEMON}`,
  "Coalition:             com.apple.CoreSimulator.SimDevice." + SHUTDOWN_SIM + " [901]",
  "Date/Time:             2026-01-15 10:00:05.500 -0500",
  "",
  "Exception Type:        EXC_CRASH (SIGKILL)",
  "Termination Reason:    Namespace LIBXPC, Code 4 XPC_EXIT_REASON_SIGTERM_TIMEOUT",
  "",
].join("\n");

before(async () => {
  h = await startHarness();
  const w = (name: string, text: string) => fs.writeFile(path.join(h.reports, name), text);
  await w("exampled-2026-01-15-100001.ips", ips(RUNTIME_DAEMON, `com.apple.CoreSimulator.SimDevice.${BOOTED_SIM}`));
  await w("exampled-2026-01-15-100002.ips", ips(RUNTIME_DAEMON, `com.apple.CoreSimulator.SimDevice.${SHUTDOWN_SIM}`));
  await w("exampled-2026-01-15-100003.crash", TEXT_REPORT);
  await w(
    "exampled-2026-01-15-100004.ips",
    ips("/Library/Developer/CoreSimulator/Volumes/ExampleOS/Library/Developer/CoreSimulator/Profiles/Runtimes/ExampleOS.simruntime/Contents/Resources/RuntimeRoot/usr/libexec/exampled", undefined),
  );
  await w("exampled-2026-01-15-100005.ips", ips("/usr/libexec/exampled", "com.example.exampled"));
});
after(async () => {
  await h.close();
});

/** `log show` runs on this Mac (not inside a simulator) since `from`. */
const macShows = (from: number) => h.calls("log").slice(from).filter((a) => a[0] === "show");

describe("logs_around_crash: crashes inside a simulator", () => {
  it("reads the booted simulator named by the coalition, not this Mac's log", async () => {
    const n = h.calls("log").length;
    const r = await h.json("logs_around_crash", { crash_report: "exampled-2026-01-15-100001.ips" });
    assert.equal(r.source, `simulator ${BOOTED_SIM}`);
    const crash = obj(r, "crash");
    assert.equal(crash.simulator, BOOTED_SIM);
    assert.equal(crash.simulator_name, "Test Sim");
    assert.match(str(crash, "simulator_detected_by"), /coalition/);
    assert.equal(crash.coalition, `com.apple.CoreSimulator.SimDevice.${BOOTED_SIM}`);
    assert.deepEqual(macShows(n), []);
    const spawn = h.calls("xcrun").filter((a) => a[1] === "spawn").at(-1) ?? [];
    assert.deepEqual(spawn.slice(0, 5), ["simctl", "spawn", BOOTED_SIM, "log", "show"]);
  });

  it("refuses (instead of reading this Mac's log) when the coalition's simulator is shut down", async () => {
    const n = h.calls("log").length;
    for (const report of ["exampled-2026-01-15-100002.ips", "exampled-2026-01-15-100003.crash"]) {
      const e = await h.error("logs_around_crash", { crash_report: report });
      assert.match(e, new RegExp(`This crash happened in simulator ${SHUTDOWN_SIM}, whose log can only be read while it is booted \\(Off Sim: Shutdown\\)`), e);
      assert.match(e, /not this Mac's \(this Mac's own exampled is a different process\)/, e);
      assert.match(e, /xcrun simctl boot/, e);
    }
    assert.deepEqual(macShows(n), []);
  });

  it("refuses a crash from a simulator runtime path when the report doesn't say which simulator", async () => {
    const n = h.calls("log").length;
    const e = await h.error("logs_around_crash", { crash_report: "exampled-2026-01-15-100004.ips" });
    assert.match(e, /inside a simulator .*not this Mac's/, e);
    assert.match(e, /list_devices .*log_show/, e);
    assert.deepEqual(macShows(n), []);
  });

  it("reads an archive for a simulator crash, and says why it's a simulator crash", async () => {
    const archive = path.join(h.dir, "sim.logarchive");
    await fs.mkdir(archive);
    await fs.writeFile(
      path.join(archive, "entries.ndjson"),
      JSON.stringify({ timestamp: "2026-01-15 10:00:04.000000-0500", messageType: "Default", processImagePath: "/x/exampled", processID: 5151, eventMessage: "archived line" }) +
        "\n",
    );
    const r = await h.json("logs_around_crash", { crash_report: "exampled-2026-01-15-100004.ips", archive });
    assert.equal(r.source, archive);
    const crash = obj(r, "crash");
    assert.equal(crash.simulator, undefined);
    assert.match(str(crash, "simulator_detected_by"), /simulator runtime/);
    assert.equal(r.total_matched, 1);
  });

  it("still reads this Mac's log for a Mac crash with an ordinary coalition", async () => {
    const r = await h.json("logs_around_crash", { crash_report: "exampled-2026-01-15-100005.ips" });
    assert.equal(r.source, "this Mac");
    const crash = obj(r, "crash");
    assert.equal(crash.simulator, undefined);
    assert.equal(crash.simulator_detected_by, undefined);
  });
});
