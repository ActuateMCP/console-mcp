/**
 * Regression tests (final review): entries caused by the server's own children are hidden whatever
 * name the child logs under after exec, including children run through execFile (xcrun devicectl /
 * simctl) and helper-daemon lines that name a child's pid, but not lines from a reused pid or ones
 * that merely contain the number; rejected predicates come with advice; a missing booted simulator
 * lists the simulators there are.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { explainLogFailure } from "../src/core/run.js";
import { messages, num } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

const LIVE = process.platform === "darwin" && !process.env.CONSOLE_MCP_SKIP_LIVE;

/**
 * A stand-in for `log` (and for `xcrun simctl spawn <udid> log`). Every line it prints is synthetic.
 * It logs under its own pid with a different process name (as xcrun -> devicectl would), and as
 * helper daemons that name its pid, plus look-alikes that must be kept. With FAKE_STATE it also
 * prints a line under the pid of every earlier fake xcrun run (devicectl / simctl from list_devices).
 */
const OWN_FAKE = `
import fs from "node:fs";
import path from "node:path";
const [mode] = process.argv.slice(2);
const p2 = (n, w = 2) => String(n).padStart(w, "0");
const stamp = (d = new Date(), o = -d.getTimezoneOffset()) =>
  d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" +
  p2(d.getSeconds()) + "." + p2(d.getMilliseconds(), 3) + "000" + (o < 0 ? "-" : "+") + p2(Math.floor(Math.abs(o) / 60)) + p2(Math.abs(o) % 60);
const OLD = "2020-01-15 10:00:00.000000+0000";
const line = (pid, proc, msg, time = stamp()) =>
  console.log(JSON.stringify({ timestamp: time, messageType: "Default", processImagePath: proc, processID: pid,
    senderImagePath: proc, subsystem: "com.example.ownproc", eventMessage: msg }));
const me = process.pid;
line(me, "/opt/example/bin/exampletool", "own-exec: logged under another name");
line(me, "/opt/example/bin/exampletool", "own-old: same pid long before we started it", OLD);
line(10, "/usr/libexec/exampled", "daemon-pid: client connected (pid " + me + ")");
line(10, "/usr/libexec/exampled", "daemon-peer: activating connection name=com.example.daemon.peer[" + me + "].0x1");
line(10, "/usr/libexec/exampled", "daemon-old: client pid=" + me, OLD);
line(10, "/usr/libexec/exampled", "daemon-number: copied " + me + " bytes");
line(10, "/usr/libexec/exampled", "daemon-othername: Process othertool[" + me + "] sent a request");
if (mode === "sim") line(10, "/usr/libexec/exampled", "daemon-simctl: Process simctl[" + me + "] sent a request");
const state = process.env.FAKE_STATE;
const pids = state && fs.existsSync(path.join(state, "pids")) ? fs.readdirSync(path.join(state, "pids")) : [];
for (const p of pids) {
  if (fs.readFileSync(path.join(state, "pids", p), "utf8") === "xcrun") line(Number(p), "/opt/example/bin/devicectl", "xcrun-child: logged by an earlier xcrun run");
}
line(11, "/usr/libexec/otherd", "unrelated line");
`;

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Synthetic simulator list: none booted, 14 available (iOS phones/pads on two runtimes, a watch) and one unavailable. */
function simList(): string {
  const devs = (prefix: string, names: string[]) =>
    names.map((name, i) => ({ udid: `${prefix}-0000-0000-0000-${String(i).padStart(12, "0")}`, name, state: "Shutdown", isAvailable: true }));
  return JSON.stringify({
    devices: {
      "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": devs("AAAAAAAA", ["Example Watch"]),
      "com.apple.CoreSimulator.SimRuntime.iOS-17-0": devs("BBBBBBBB", ["Old Phone 1", "Old Pad 1", "Old Phone 2"]),
      "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
        ...devs("CCCCCCCC", ["New iPad A", "New iPhone A", "New iPhone B", "New iPad B", "New iPhone C", "New iPhone D", "New iPhone E", "New iPhone F", "New iPhone G", "New iPhone H"]),
        { udid: "DDDDDDDD-0000-0000-0000-000000000000", name: "Gone iPhone", state: "Shutdown", isAvailable: false },
      ],
    },
  });
}

describe("own children's entries are left out, whatever they are called", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
    const bin = path.join(h.dir, "bin");
    const script = path.join(h.dir, "own-fake.mjs");
    await fs.writeFile(script, OWN_FAKE);
    const node = shQuote(process.execPath);
    await fs.writeFile(path.join(bin, "log"), `#!/bin/sh\nexec ${node} ${shQuote(script)} mac "$@"\n`);
    await fs.rename(path.join(bin, "xcrun"), path.join(bin, "xcrun-orig"));
    await fs.writeFile(
      path.join(bin, "xcrun"),
      `#!/bin/sh\nif [ "$1" = simctl ] && [ "$2" = spawn ]; then exec ${node} ${shQuote(script)} sim "$@"; fi\n` +
        `exec ${shQuote(path.join(bin, "xcrun-orig"))} "$@"\n`,
    );
    await fs.chmod(path.join(bin, "xcrun"), 0o755);
  });
  after(async () => h.close());

  it("hides own-pid lines under another name and daemon lines naming the pid, keeps reused pids and look-alikes", async () => {
    const r = await h.json("log_show", {});
    const kept = messages(r).map((m) => m.split(":")[0]);
    assert.deepEqual(kept.sort(), ["daemon-number", "daemon-old", "daemon-othername", "own-old", "unrelated line"]);
    assert.equal(num(r, "hidden_own_entries"), 3);
  });

  it("also hides lines from children started through execFile (xcrun devicectl / simctl)", async () => {
    await h.json("list_devices", {});
    const r = await h.json("log_show", {});
    assert.ok(!messages(r).some((m) => m.startsWith("xcrun-child")), "earlier xcrun runs' lines are hidden");
    // list_devices runs xcrun twice (devicectl, simctl), and the log run itself hides 3.
    assert.equal(num(r, "hidden_own_entries"), 5);
  });

  it("names a tool run through xcrun as its own (simctl[pid])", async () => {
    const r = await h.json("log_show", { simulator: "booted" });
    assert.ok(!messages(r).some((m) => m.startsWith("daemon-simctl")));
    assert.ok(messages(r).some((m) => m.startsWith("daemon-othername")));
  });

  it("in an archive, only lines with our pid and our process name count", async () => {
    // The fake `log` reads nothing from it, but the archive has to exist.
    const archive = path.join(h.dir, "x.logarchive");
    await fs.mkdir(archive, { recursive: true });
    const r = await h.json("log_show", { archive });
    const kept = messages(r).map((m) => m.split(":")[0]);
    assert.ok(kept.includes("own-exec"), "another name under our pid is kept in an archive");
    assert.ok(kept.includes("daemon-pid"), "daemon attribution is off in an archive");
  });
});

describe("rejected predicates come with advice", () => {
  it("explainLogFailure: unknown field, unparsable predicate, anything else", () => {
    const field = explainLogFailure("log: invalid predicate:\nno such field: Example\n");
    assert.match(field, /^log: invalid predicate: no such field: Example\. "Example" was read as a field name: quote string values/);
    assert.match(field, /structured filters \(process, subsystem/);

    const quote = explainLogFailure('log: Bad predicate (Unable to parse the format string "eventMessage CONTAINS "abc"): eventMessage CONTAINS "abc\n');
    assert.match(quote, /Problem: a double quote isn't closed\./);
    assert.match(quote, /CONTAINS\[c\]/);

    const word = explainLogFailure('log: Bad predicate (Unable to parse the format string "process == "a" ANDD (subsystem == "b""): process == "a" ANDD (subsystem == "b"');
    assert.match(word, /Problem: the parentheses don't balance; not a predicate keyword: ANDD\./);

    assert.match(explainLogFailure('log: Bad predicate (Unable to parse the format string "process == "a" AND"): process == "a" AND'), /ends with an operator/);
    assert.equal(explainLogFailure("log: Could not open archive\n"), "log: Could not open archive\n");
  });

  it("log_show and log_summary errors carry it", async () => {
    const h = await startHarness();
    try {
      assert.match(await h.error("log_show", { predicate: "BOGUS ==" }), /log show failed \(this Mac\): log: Invalid predicate.*not a predicate keyword: BOGUS; it ends with an operator\..*structured filters/);
      assert.match(await h.error("log_summary", { predicate: "BOGUS" }), /structured filters/);
    } finally {
      await h.close();
    }
  });

  it("live: the real log's messages", { skip: LIVE ? false : "needs macOS, and CONSOLE_MCP_SKIP_LIVE unset" }, async () => {
    const h = await startHarness({ realLog: true });
    try {
      assert.match(await h.error("log_show", { predicate: 'eventMessage CONTAINS "abc', last: "1s" }), /a double quote isn't closed/);
      assert.match(await h.error("log_show", { predicate: "process == ExampleName", last: "1s" }), /"ExampleName" was read as a field name/);
    } finally {
      await h.close();
    }
  });
});

describe("no booted simulator: the error lists the simulators there are", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
    const bin = path.join(h.dir, "bin");
    await fs.writeFile(path.join(h.dir, "sims.json"), simList());
    await fs.rename(path.join(bin, "xcrun"), path.join(bin, "xcrun-orig"));
    await fs.writeFile(
      path.join(bin, "xcrun"),
      `#!/bin/sh\nif [ "$1" = simctl ] && [ "$2" = list ]; then exec /bin/cat ${shQuote(path.join(h.dir, "sims.json"))}; fi\n` +
        `exec ${shQuote(path.join(bin, "xcrun-orig"))} "$@"\n`,
    );
    await fs.chmod(path.join(bin, "xcrun"), 0o755);
  });
  after(async () => h.close());

  it("booted: says how to boot one and lists iOS phones on the newest runtime first, at most 10", async () => {
    const e = await h.error("log_show", { simulator: "booted" });
    assert.match(e, /No simulator is booted\. Boot one with `xcrun simctl boot <UDID>` or by opening Simulator\.app/);
    assert.match(e, /Simulators: New iPhone A \(CCCCCCCC-0000-0000-0000-000000000001, iOS 18\.2, Shutdown\); New iPhone B/);
    assert.ok(e.indexOf("New iPhone H") < e.indexOf("New iPad A"), "phones before pads");
    assert.doesNotMatch(e, /Old Phone|Example Watch|Gone iPhone/);
    assert.match(e, /and 4 more \(list_devices with booted_simulators_only: false\)\.$/);
  });

  it("unknown name lists them too; a shut-down one gets its own boot command", async () => {
    assert.match(await h.error("log_show", { simulator: "Nope" }), /No simulator named Nope\. Simulators: New iPhone A/);
    assert.match(
      await h.error("log_show", { simulator: "Old Pad 1" }),
      /Simulator Old Pad 1 is not booted \(state: Shutdown\)\. Boot it with `xcrun simctl boot BBBBBBBB-0000-0000-0000-000000000001`/,
    );
  });
});
