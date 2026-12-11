/**
 * Regression tests for device handling: idevicesyslog archives piped to tar, device name resolution,
 * syslog year rollover and env-var config parsing. Uses throwaway fake tools written to a temp folder.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it, mock } from "node:test";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "core");
const UDID_A = "00000000-00000000000000AA";
const UDID_B = "00000000-00000000000000BB";

let dir = "";
let idevice: typeof import("../src/core/idevice.js");
let devicectl: typeof import("../src/core/devicectl.js");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function script(name: string, body: string) {
  const p = path.join(dir, "bin", name);
  await fs.writeFile(p, body);
  await fs.chmod(p, 0o755);
}

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "console-mcp-regress-")));
  await fs.mkdir(path.join(dir, "bin"));
  await fs.mkdir(path.join(dir, "src"));
  await fs.writeFile(path.join(dir, "src", "Info.plist"), "<plist><dict/></plist>\n");
  await fs.writeFile(path.join(dir, "src", "data.bin"), "x".repeat(3000));
  // Far more than a pipe holds, so idevicesyslog would block on it once tar has given up.
  await fs.writeFile(path.join(dir, "garbage.bin"), "x".repeat(8 * 1024 * 1024));
  const tar = spawnSync("/usr/bin/tar", ["--no-mac-metadata", "-c", "-f", path.join(dir, "archive.tar"), "-C", path.join(dir, "src"), "Info.plist", "data.bin"]);
  assert.equal(tar.status, 0);

  // idevicesyslog: behaviour picked by FAKE_MODE; records its pid so the tests can check it is gone.
  await script(
    "idevicesyslog",
    `#!/bin/sh
echo $$ > "${dir}/syslog.pid"
case "$FAKE_MODE" in
  ok) exec cat "${dir}/archive.tar" ;;
  garbage) exec cat "${dir}/garbage.bin" ;;
  partial) head -c 1024 "${dir}/archive.tar"; kill -KILL $$ ;;
  hang) trap '' TERM; exec /bin/sleep 60 ;;
esac
exit 1
`,
  );
  // xcrun devicectl: two paired devices with the same name.
  const doc = {
    info: { outcome: "success" },
    result: {
      devices: [
        { hardwareProperties: { udid: UDID_A, platform: "iOS" }, deviceProperties: { name: "iPhone" }, connectionProperties: { tunnelState: "unavailable" } },
        { hardwareProperties: { udid: UDID_B, platform: "iOS" }, deviceProperties: { name: "iPhone" }, connectionProperties: { tunnelState: "connected" } },
      ],
    },
  };
  await fs.writeFile(path.join(dir, "devices.json"), JSON.stringify(doc));
  await script(
    "xcrun",
    `#!/bin/sh
if [ "$1" = simctl ]; then echo '{"devices":{}}'; exit 0; fi
while [ $# -gt 0 ]; do
  if [ "$1" = --json-output ]; then cp "${dir}/devices.json" "$2"; exit 0; fi
  shift
done
exit 1
`,
  );
  process.env.CONSOLE_MCP_IDEVICE_DIR = path.join(dir, "bin");
  process.env.CONSOLE_MCP_XCRUN = path.join(dir, "bin", "xcrun");
  idevice = await import("../src/core/idevice.js");
  devicectl = await import("../src/core/devicectl.js");
});

after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("collectDeviceArchive", () => {
  const target = { udid: UDID_A, network: false };
  const lastPid = () => Number(readFileSync(path.join(dir, "syslog.pid"), "utf8").trim());

  it("unpacks a whole archive", async () => {
    process.env.FAKE_MODE = "ok";
    const out = path.join(dir, "ok.logarchive");
    await idevice.collectDeviceArchive(target, out, undefined, 20_000);
    assert.ok(existsSync(path.join(out, "Info.plist")));
  });

  it("stops idevicesyslog and cleans up when tar rejects the stream", async () => {
    process.env.FAKE_MODE = "garbage";
    const out = path.join(dir, "garbage.logarchive");
    await assert.rejects(idevice.collectDeviceArchive(target, out, undefined, 20_000), /Unpacking the device archive failed/);
    assert.equal(alive(lastPid()), false, "idevicesyslog was left running");
    assert.equal(existsSync(out), false);
  });

  it("does not accept a partial archive when idevicesyslog is killed", async () => {
    process.env.FAKE_MODE = "partial";
    const out = path.join(dir, "partial.logarchive");
    await assert.rejects(idevice.collectDeviceArchive(target, out, undefined, 20_000), /idevicesyslog archive failed/);
    assert.equal(existsSync(out), false);
  });

  it("on timeout, leaves no process running", async () => {
    process.env.FAKE_MODE = "hang";
    const out = path.join(dir, "hang.logarchive");
    await assert.rejects(idevice.collectDeviceArchive(target, out, undefined, 500), /took longer than 0.5s/);
    await sleep(100);
    assert.equal(alive(lastPid()), false, "idevicesyslog was left running");
    assert.equal(existsSync(out), false);
  });
});

describe("resolvePhysicalDevice", () => {
  it("refuses a name that several devices share, and accepts their UDIDs", async () => {
    await assert.rejects(devicectl.resolvePhysicalDevice("iPhone"), (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, /Several devices are named iPhone; use the UDID/);
      assert.ok(e.message.includes(UDID_A) && e.message.includes(UDID_B));
      return true;
    });
    assert.equal((await devicectl.resolvePhysicalDevice(UDID_B)).udid, UDID_B);
  });
});

describe("SyslogParser year", () => {
  const parse = (line: string): string => {
    const got: string[] = [];
    const p = new idevice.SyslogParser((e) => got.push(e.time), 2000);
    p.line(line);
    p.flush();
    assert.equal(got.length, 1);
    return got[0];
  };

  it("puts a January line read on Dec 31 in the next year", () => {
    mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 31, 23, 59, 58).getTime() });
    try {
      assert.equal(parse("Jan  1 00:00:01.000000 ExampleApp[1] <Notice>: happy new year"), "2027-01-01 00:00:01.000000");
      assert.equal(parse("Dec 31 23:59:57.000000 ExampleApp[1] <Notice>: still this year"), "2026-12-31 23:59:57.000000");
    } finally {
      mock.timers.reset();
    }
  });

  it("puts a December line read on Jan 1 in the previous year", () => {
    mock.timers.enable({ apis: ["Date"], now: new Date(2027, 0, 1, 0, 0, 2).getTime() });
    try {
      assert.equal(parse("Dec 31 23:59:59.000000 ExampleApp[1] <Notice>: last year"), "2026-12-31 23:59:59.000000");
    } finally {
      mock.timers.reset();
    }
  });
});

describe("config from the environment", () => {
  const load = (env: Record<string, string>) => {
    const base: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CONSOLE_MCP_")) base[k] = v;
    const code = `const c = await import(${JSON.stringify(path.join(SRC, "config.js"))}); console.log(JSON.stringify({ max: c.MAX_MSG_CHARS, logs: c.LOG_DIRS, reports: c.REPORT_DIRS }));`;
    return spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...base, HOME: "/home-for-test", ...env }, encoding: "utf8" });
  };

  it("rejects a message limit that is not a positive whole number", () => {
    for (const bad of ["abc", "0", "-5", "1.5"]) {
      const r = load({ CONSOLE_MCP_MAX_MSG_CHARS: bad });
      assert.notEqual(r.status, 0, `accepted ${bad}`);
      assert.match(r.stderr, /CONSOLE_MCP_MAX_MSG_CHARS must be a positive whole number/);
    }
    const ok = load({ CONSOLE_MCP_MAX_MSG_CHARS: "500" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /"max":500/);
    const empty = load({ CONSOLE_MCP_MAX_MSG_CHARS: "" });
    assert.match(empty.stdout, /"max":2000/);
  });

  it("expands ~ in folder lists and rejects relative folders", () => {
    const r = load({ CONSOLE_MCP_LOG_DIRS: "~/Library/Logs:/var/log", CONSOLE_MCP_REPORT_DIRS: "~" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('"logs":["/home-for-test/Library/Logs","/var/log"]'), r.stdout);
    assert.ok(r.stdout.includes('"reports":["/home-for-test"]'), r.stdout);
    const rel = load({ CONSOLE_MCP_LOG_DIRS: "logs" });
    assert.notEqual(rel.status, 0);
    assert.match(rel.stderr, /CONSOLE_MCP_LOG_DIRS must list absolute folders, not "logs"/);
  });
});
