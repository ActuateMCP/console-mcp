/**
 * Regression tests: log_summary's template cap note, and list_device_crash_reports' `kind`,
 * `by_kind`, kind filter and local `modified` times. All names and data are synthetic.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { deviceReportKind } from "../src/core/devicectl.js";
import { MAX_TEMPLATES } from "../src/tools/summary.js";
import { arr, num, obj, objs, parseObject, str, type JsonObject } from "./helpers/json.js";
import { type Harness, ROOT, startHarness, toolText } from "./helpers/server.js";

const UDID = "00000000-00000000000000CC";

describe("deviceReportKind", () => {
  it("labels reports by file name", () => {
    const cases: [string, string][] = [
      ["SampleApp-2026-01-15-100005.ips", "crash"],
      ["Retired/SampleApp-2026-01-15-100005.0002.ips", "crash"],
      ["SampleApp.crash", "crash"],
      ["JetsamEvent-2026-01-15-100005.ips", "jetsam"],
      ["sampled.diskwrites_resource-2026-01-15-100005.ips", "resource"],
      ["sampled.cpu_resource-2026-01-15-100005.ips", "resource"],
      ["sampled.wakeups_resource-2026-01-15-100005.ips", "resource"],
      ["ExcUserFault_SampleApp-2026-01-15-100005.ips", "user_fault"],
      ["stacks-2026-01-15-100005.ips", "hang"],
      ["SampleApp-2026-01-15-100005.spin", "hang"],
      ["Folder/sample-trace_2026-01-15-100005.tailspin", "trace"],
      ["DiagnosticRequest_com.example.sample-2026-01-15-100005.ips", "diagnostic"],
      ["Analytics-2026-01-15-100005.ips", "analytics"],
      ["Retired/Analytics-2026-01-15-100005.ips.ca.synced", "analytics"],
      ["SiriSearchFeedback-2026-01-15-100005.ips", "analytics"],
      ["xp_amp_sample-2026-01-15-100005.ips", "analytics"],
      ["Retired/log-power-2026-01-15-100005.session", "analytics"],
      ["ProxiedDevice-0000/deviceMetadata.proxy", "metadata"],
      ["Folder/sample_last.plist", "metadata"],
      ["notes.txt", "metadata"],
    ];
    for (const [name, kind] of cases) assert.equal(deviceReportKind(name), kind, name);
  });
});

describe("list_device_crash_reports kinds and times", () => {
  let dir = "";
  let client: Client;
  const call = async (args: Record<string, unknown>): Promise<JsonObject> => {
    const r = toolText(await client.callTool({ name: "list_device_crash_reports", arguments: args }));
    assert.equal(r.isError, false, r.text);
    return parseObject(r.text);
  };

  before(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "console-mcp-review-")));
    const devices = {
      info: { outcome: "success" },
      result: {
        devices: [{ hardwareProperties: { udid: UDID, platform: "iOS" }, deviceProperties: { name: "Sample Phone" }, connectionProperties: { tunnelState: "connected" } }],
      },
    };
    const files = {
      info: { outcome: "success" },
      result: {
        files: [
          { relativePath: "SampleApp-2026-01-15-100005.ips", metadata: { size: 10, lastModDate: "2026-01-15T16:00:05Z" } },
          { relativePath: "ProxiedDevice-0000/deviceMetadata.proxy", metadata: { size: 20, lastModDate: "2026-07-15T16:00:00Z" } },
          { relativePath: "JetsamEvent-2026-01-14-100000.ips", metadata: { size: 30, lastModDate: "2026-01-14T16:00:00.000Z" } },
          { relativePath: "Analytics-2026-01-13-100000.ips.ca.synced", metadata: { size: 40, lastModDate: "2026-01-13T16:00:00Z" } },
          { relativePath: "Other-2026-01-12-100000.ips", metadata: { size: 50 } },
          { relativePath: "Retired", resources: { isDirectory: true }, metadata: { lastModDate: "2026-01-16T00:00:00Z" } },
        ],
      },
    };
    await fs.writeFile(path.join(dir, "devices.json"), JSON.stringify(devices));
    await fs.writeFile(path.join(dir, "files.json"), JSON.stringify(files));
    const xcrun = path.join(dir, "xcrun");
    await fs.writeFile(
      xcrun,
      `#!/bin/sh
if [ "$1" = simctl ]; then echo '{"devices":{}}'; exit 0; fi
src="${dir}/devices.json"
case "$*" in *"info files"*) src="${dir}/files.json" ;; esac
while [ $# -gt 0 ]; do
  if [ "$1" = --json-output ]; then cp "$src" "$2"; exit 0; fi
  shift
done
exit 1
`,
    );
    await fs.chmod(xcrun, 0o755);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CONSOLE_MCP_")) env[k] = v;
    Object.assign(env, { CONSOLE_MCP_XCRUN: xcrun, TZ: "America/Chicago" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, "build-test", "src", "index.js")], env, stderr: "pipe" });
    client = new Client({ name: "review-tests", version: "0.0.0" });
    await client.connect(transport);
  });

  after(async () => {
    await client.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("labels each file, counts kinds, and shows local times with offset, newest first", async () => {
    const r = await call({ device: "Sample Phone" });
    assert.deepEqual(obj(r, "by_kind"), { metadata: 1, crash: 2, jetsam: 1, analytics: 1 });
    assert.equal(num(r, "total"), 5);
    assert.deepEqual(objs(r, "reports"), [
      { path: "ProxiedDevice-0000/deviceMetadata.proxy", kind: "metadata", size: 20, modified: "2026-07-15 11:00:00-0500" },
      { path: "SampleApp-2026-01-15-100005.ips", kind: "crash", size: 10, modified: "2026-01-15 10:00:05-0600" },
      { path: "JetsamEvent-2026-01-14-100000.ips", kind: "jetsam", size: 30, modified: "2026-01-14 10:00:00-0600" },
      { path: "Analytics-2026-01-13-100000.ips.ca.synced", kind: "analytics", size: 40, modified: "2026-01-13 10:00:00-0600" },
      { path: "Other-2026-01-12-100000.ips", kind: "crash", size: 50 },
    ]);
  });

  it("filters by kind, after path_contains, keeping by_kind for the whole listing", async () => {
    const r = await call({ device: UDID, kind: "crash" });
    assert.equal(num(r, "total"), 2);
    assert.deepEqual(objs(r, "reports").map((x) => str(x, "path")), ["SampleApp-2026-01-15-100005.ips", "Other-2026-01-12-100000.ips"]);
    assert.deepEqual(obj(r, "by_kind"), { metadata: 1, crash: 2, jetsam: 1, analytics: 1 });
    const narrowed = await call({ device: UDID, kind: "crash", path_contains: "sampleapp" });
    assert.equal(num(narrowed, "total"), 1);
    assert.deepEqual(obj(narrowed, "by_kind"), { crash: 1 });
  });

  it("rejects an unknown kind", async () => {
    let failed = false;
    try {
      const r = toolText(await client.callTool({ name: "list_device_crash_reports", arguments: { device: UDID, kind: "bogus" } }));
      failed = r.isError;
    } catch {
      failed = true;
    }
    assert.ok(failed);
  });
});

describe("log_summary template cap", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });

  /** A word with no digits, distinct for each i, so every message gets its own template. */
  const word = (i: number) => {
    let s = "";
    do {
      s = String.fromCharCode(97 + (i % 26)) + s;
      i = Math.floor(i / 26);
    } while (i > 0);
    return s;
  };

  it("says what is exact and how to get complete tables when capped", async () => {
    const archive = path.join(h.dir, "many.logarchive");
    await fs.mkdir(archive);
    const extra = 5;
    const lines: string[] = [];
    for (let i = 0; i < MAX_TEMPLATES + extra; i++) {
      lines.push(
        JSON.stringify({
          timestamp: "2026-01-15 08:00:00.000000-0500",
          messageType: i % 2 ? "Default" : "Error",
          processImagePath: "/usr/libexec/sampled",
          processID: 9,
          eventMessage: `sample ${word(i)}`,
        }),
      );
    }
    // A template seen before the cap keeps counting after it.
    lines.push(JSON.stringify({ timestamp: "2026-01-15 08:00:01.000000-0500", messageType: "Default", processImagePath: "/usr/libexec/sampled", processID: 9, eventMessage: "sample a" }));
    await fs.writeFile(path.join(archive, "entries.ndjson"), lines.join("\n") + "\n");

    const r = await h.json("log_summary", { archive, top: 1, include_examples: false }, 120_000);
    assert.equal(num(r, "total"), MAX_TEMPLATES + extra + 1);
    assert.equal(num(r, "distinct_templates"), MAX_TEMPLATES);
    const capped = arr(r, "capped").map(String);
    assert.ok(capped.some((c) => c.startsWith(`${extra} entries had a template beyond`)), capped.join(" | "));
    const note = capped[capped.length - 1];
    assert.match(note, /total, by_type, error_fault, histogram and every listed count are exact/);
    assert.match(note, /narrow with process, subsystem or message_type, or use a shorter range/);
    const top = objs(r, "top_messages");
    assert.deepEqual(top.map((t) => [t.template, t.count]), [["sample a", 2]]);
  });
});
