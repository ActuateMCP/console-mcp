/**
 * Regression tests: list_crash_reports gives each report a `kind` and (when the name has one) the
 * `process`, filters on both, and counts kinds in `by_kind` like list_device_crash_reports.
 * All file names and contents are synthetic.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { isRecord, num, obj, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

/** name -> [kind, process or undefined] */
const NAMES: Record<string, [string, string | undefined]> = {
  "ExampleTool-2026-01-15-100000.ips": ["crash", "ExampleTool"],
  "ExampleTool-2026-01-15-100001.000.ips": ["crash", "ExampleTool"],
  "Example Helper (Renderer)-2026-01-15-100002.ips": ["crash", "Example Helper (Renderer)"],
  "ExampleTool-2026-01-15-100003.crash": ["crash", "ExampleTool"],
  "ExcUserFault_exampled-2026-01-15-100004.ips": ["user_fault", "exampled"],
  "JetsamEvent-2026-01-15-100005.ips": ["jetsam", undefined],
  "Analytics-2026-01-15-100006.core_analytics": ["analytics", undefined],
  "Analytics-Census-2026-01-15-100007.core_analytics": ["analytics", undefined],
  "SFA-example.json_2026-01-15-100008_test-host.diag": ["analytics", undefined],
  "proactive_event_tracker-com_example_2026-01-15-100009_test-host.diag": ["analytics", undefined],
  "exampled_2026-01-15-100010_test-host.cpu_resource.diag": ["resource", "exampled"],
  "exampled_2026-01-15-100011_test-host.diskwrites_resource.diag": ["resource", "exampled"],
  "Example App_2026-01-15-100012_test-host.diag": ["resource", "Example App"],
  "disk writes_2026-01-15-100013_test-host.diag": ["resource", undefined],
  "exampled.cpu_resource-2026-01-15-100014.ips": ["resource", "exampled"],
  "DiagnosticRequest_com.example.task_2026-01-15-100015_test-host.diag": ["diagnostic", undefined],
  "ExampleTool_2026-01-15-100016_test-host.spin": ["hang", "ExampleTool"],
  "ExampleTool_2026-01-15-100017_test-host.hang": ["hang", "ExampleTool"],
  "stacks+com.example.svc-2026-01-15-100018.ips": ["hang", "com.example.svc"],
  "panic-full-2026-01-15-100019.panic": ["crash", undefined],
  "notes.txt": ["metadata", undefined],
};

describe("list_crash_reports kind and process", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
    for (const name of await fs.readdir(h.reports)) await fs.rm(path.join(h.reports, name), { recursive: true });
    for (const name of Object.keys(NAMES)) await fs.writeFile(path.join(h.reports, name), "synthetic\n");
  });
  after(async () => {
    await h.close();
  });

  it("guesses kind and process from each name", async () => {
    const r = await h.json("list_crash_reports", { limit: 500 });
    const got = objs(r, "reports");
    assert.equal(got.length, Object.keys(NAMES).length);
    for (const x of got) {
      const want = NAMES[str(x, "name")];
      assert.ok(want !== undefined, str(x, "name"));
      assert.equal(x.kind, want[0], `kind of ${str(x, "name")}`);
      assert.equal(x.process, want[1], `process of ${str(x, "name")}`);
      if (want[1] === undefined) assert.ok(!("process" in x), `no process key for ${str(x, "name")}`);
    }
    const counts: Record<string, number> = {};
    for (const [k] of Object.values(NAMES)) counts[k] = (counts[k] ?? 0) + 1;
    assert.deepEqual(obj(r, "by_kind"), counts);
    assert.equal(num(r, "total"), Object.keys(NAMES).length);
  });

  it("filters by kind, keeping by_kind for everything else that matched", async () => {
    const r = await h.json("list_crash_reports", { kind: "resource", limit: 2 });
    assert.equal(num(r, "total"), 5);
    assert.equal(num(r, "returned"), 2);
    assert.ok(objs(r, "reports").every((x) => x.kind === "resource"));
    const byKind = obj(r, "by_kind");
    assert.equal(byKind.crash, 5);
    assert.equal(byKind.resource, 5);
  });

  it("filters by process: case-insensitive, whole name", async () => {
    const r = await h.json("list_crash_reports", { process: "EXAMPLED", limit: 500 });
    assert.deepEqual(
      objs(r, "reports").map((x) => str(x, "name")).sort(),
      [
        "ExcUserFault_exampled-2026-01-15-100004.ips",
        "exampled.cpu_resource-2026-01-15-100014.ips",
        "exampled_2026-01-15-100010_test-host.cpu_resource.diag",
        "exampled_2026-01-15-100011_test-host.diskwrites_resource.diag",
      ],
    );
    const helper = await h.json("list_crash_reports", { process: "example helper (renderer)" });
    assert.deepEqual(objs(helper, "reports").map((x) => str(x, "name")), ["Example Helper (Renderer)-2026-01-15-100002.ips"]);
    const part = await h.json("list_crash_reports", { process: "Example" });
    assert.equal(num(part, "total"), 0, "a part of the name doesn't match");
    assert.ok(isRecord(part.by_kind));
    const both = await h.json("list_crash_reports", { process: "exampletool", kind: "hang" });
    assert.equal(num(both, "total"), 2);
  });

  it("rejects an unknown kind", async () => {
    const r = await h.call("list_crash_reports", { kind: "nonsense" });
    assert.equal(r.isError, true);
  });
});
