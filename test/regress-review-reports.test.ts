/**
 * Regression tests: Jetsam (bug_type 298) reports get a short readable summary instead of
 * hundreds of KB of JSON, and list_crash_reports gives local times with the UTC offset like `log` does.
 * All report contents are synthetic.
 */
// Fixed zone (with daylight saving) for the server child, so local times are exact. Set before the harness starts it.
process.env.TZ = "America/Chicago";

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { formatIps } from "../src/core/ips.js";
import { objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

const PAGE = 16384;
const MB_PAGES = 1048576 / PAGE; // pages per MB

function proc(name: string, pid: number, mb: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    pid,
    rpages: mb * MB_PAGES,
    lifetimeMax: mb * 2 * MB_PAGES,
    purgeable: 0,
    states: ["daemon"],
    coalition: 100 + pid,
    priority: 3,
    uuid: "00000000-0000-0000-0000-000000000000",
    ...extra,
  };
}

function jetsam(): string {
  const header = JSON.stringify({
    bug_type: "298",
    timestamp: "2026-01-15 10:00:00.00 -0600",
    os_version: "macOS 99.0 (99A1)",
    incident_id: "11111111-2222-3333-4444-555555555555",
  });
  const processes = [
    proc("KilledDaemon", 501, 20, { reason: "per-process-limit", purgeable: 2 * MB_PAGES }),
    proc("ExampleBigApp", 600, 1000, { states: ["frontmost", "resume"] }),
    proc("VictimTwo", 502, 3, { reason: "vm-pageshortage" }),
  ];
  for (let i = 0; i < 30; i++) processes.push(proc(`Filler${i}`, 1000 + i, 1 + i));
  const body = {
    build: "macOS 99.0 (99A1)",
    product: "Mac99,1",
    incident: "11111111-2222-3333-4444-555555555555",
    date: "2026-01-15 10:00:00.42 -0600",
    bug_type: "298",
    memoryStatus: {
      pageSize: PAGE,
      compressorSize: 512 * MB_PAGES,
      uncompressed: 1024 * MB_PAGES,
      largestZone: "EXAMPLE_ZONE",
      largestZoneSize: 64 * 1048576,
      memoryPages: { free: 100 * MB_PAGES, active: 2000 * MB_PAGES, wired: 300 * MB_PAGES, throttled: 0 },
    },
    largestProcess: "ExampleBigApp",
    processes,
  };
  return header + "\n" + JSON.stringify(body, null, 2) + "\n";
}

describe("jetsam report summary", () => {
  it("summarises a bug_type 298 report", () => {
    const f = formatIps(jetsam());
    assert.equal(f.format, "readable");
    assert.equal(f.bugType, "298");
    const t = f.text;
    assert.ok(t.startsWith("Jetsam Event (low memory)\n"), t);
    assert.ok(t.includes("Date/Time:             2026-01-15 10:00:00.42 -0600"), t);
    assert.ok(t.includes("OS Version:            macOS 99.0 (99A1)"), t);
    assert.ok(t.includes("Hardware Model:        Mac99,1"), t);
    assert.ok(t.includes("Page Size:             16384 bytes"), t);
    assert.ok(t.includes("Largest Process:       ExampleBigApp"), t);
    assert.ok(t.includes("free 100 MB, active 2000 MB, wired 300 MB, throttled 0 MB"), t);
    assert.ok(t.includes("compressor 512 MB (holding 1024 MB uncompressed), largest zone EXAMPLE_ZONE 64 MB"), t);
    assert.ok(t.includes("Killed Processes (2):"), t);
    assert.ok(
      t.includes("  KilledDaemon [501]  killed: per-process-limit  resident 20 MB  lifetime max 40 MB  purgeable 2.0 MB  priority 3  coalition 601  states: daemon"),
      t,
    );
    assert.ok(t.includes("  VictimTwo [502]  killed: vm-pageshortage  resident 3.0 MB"), t);
    assert.ok(t.includes("Top 15 Processes by Resident Memory:\n  ExampleBigApp [600]  resident 1000 MB  lifetime max 2000 MB  states: frontmost,resume\n  Filler29"), t);
    assert.ok(t.includes("33 processes in this report; format 'raw' gives every process and field."), t);
    assert.ok(!t.includes("Filler0 "), "only the top 15 are listed");
    assert.ok(t.length < 3000, `summary should be short, got ${t.length} chars`);
  });

  it("shows pages when there is no page size, and says when nothing was killed", () => {
    const header = JSON.stringify({ bug_type: "298" });
    const body = { processes: [{ name: "Solo", pid: 7, rpages: 10 }] };
    const t = formatIps(header + "\n" + JSON.stringify(body)).text;
    assert.ok(t.includes("Killed Processes: none recorded"), t);
    assert.ok(t.includes("  Solo [7]  resident 10 pages"), t);
  });

  it("falls back to pretty-printed JSON when the body isn't the expected shape", () => {
    const header = JSON.stringify({ bug_type: "298" });
    const f = formatIps(header + "\n" + JSON.stringify({ processes: "not a list" }));
    assert.equal(f.format, "raw");
    assert.match(f.note ?? "", /No readable layout exists for bug_type 298/);
  });
});

describe("list_crash_reports times", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });

  it("gives local time with the UTC offset and reads the Jetsam summary over MCP", async () => {
    const w = async (name: string, iso: string, data = "x\n") => {
      const p = path.join(h.reports, name);
      await fs.writeFile(p, data);
      const t = new Date(iso);
      await fs.utimes(p, t, t);
    };
    // Around the end of daylight saving: B is newer but its local clock time reads earlier.
    await w("A.ips", "2026-11-01T06:30:00Z"); // 01:30 CDT
    await w("B.ips", "2026-11-01T07:10:00Z"); // 01:10 CST
    await w("JetsamEvent-2026-01-15-100000.ips", "2026-07-01T12:00:00Z", jetsam());
    const r = await h.json("list_crash_reports", { name_contains: ".ips" });
    const byName = new Map(objs(r, "reports").map((x) => [str(x, "name"), str(x, "modified")]));
    assert.equal(byName.get("A.ips"), "2026-11-01 01:30:00-0500");
    assert.equal(byName.get("B.ips"), "2026-11-01 01:10:00-0600");
    assert.equal(byName.get("JetsamEvent-2026-01-15-100000.ips"), "2026-07-01 07:00:00-0500");
    const names = objs(r, "reports").map((x) => str(x, "name"));
    const mine = names.filter((n) => n === "A.ips" || n === "B.ips" || n.startsWith("JetsamEvent-"));
    assert.deepEqual(mine, ["B.ips", "A.ips", "JetsamEvent-2026-01-15-100000.ips"]);

    const read = await h.call("read_crash_report", { name: "JetsamEvent-2026-01-15-100000.ips" });
    assert.equal(read.isError, false, read.text);
    assert.match(read.text, /^# JetsamEvent-2026-01-15-100000\.ips \(readable, /);
    assert.ok(read.text.includes("Killed Processes (2):"), read.text);
  });
});
