/**
 * Regression tests from pre-publication QA of the tool schemas: unknown arguments are refused,
 * `last` must be positive, dates are checked and normalised, raw predicates must balance,
 * integer filters have sensible bounds, and save_search can build on a saved search.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { after, before, describe, it } from "node:test";
import {
  buildPredicate,
  checkTimeRange,
  dateMs,
  isValidDate,
  mergeFilters,
  normalizeDate,
  predicateBalanceProblem,
} from "../src/core/filters.js";
import { isRecord, obj, parseObject, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

const logRuns = () => h.calls("log").length;

describe("unknown arguments", () => {
  it("every tool advertises additionalProperties: false", async () => {
    const { tools } = await h.client.listTools();
    assert.ok(tools.length > 10);
    for (const t of tools) assert.equal(t.inputSchema.additionalProperties, false, t.name);
  });

  it("are refused with their name, before anything runs", async () => {
    const before = logRuns();
    const cases: [string, Record<string, unknown>, string][] = [
      ["log_show", { processs: "exampled" }, "processs"],
      ["log_show", { device: "Example Phone" }, "device"],
      ["log_show", { sender: "Example" }, "sender"],
      ["log_summary", { limit: 5 }, "limit"],
      ["log_summary", { collapse: "all" }, "collapse"],
      ["log_stream", { last: "5m", seconds: 1 }, "last"],
      ["list_saved_searches", { x: 1 }, "x"],
    ];
    for (const [tool, args, key] of cases) {
      assert.match(await h.error(tool, args), new RegExp(`Unrecognized key: "${key}"`), tool);
    }
    // Nested objects were already strict.
    assert.match(await h.error("log_show", { exclude: { proces: ["x"] } }), /Unrecognized key: "proces"/);
    assert.equal(logRuns(), before, "log ran for a refused call");
  });
});

describe("last", () => {
  it("must be a positive amount", async () => {
    for (const last of ["0s", "0m", "00h", "0d"]) {
      assert.match(await h.error("log_show", { last }), /must match pattern|positive amount/, last);
      await h.error("log_summary", { last });
    }
  });

  it("still takes 'boot' and leading zeros", async () => {
    await h.json("log_show", { last: "boot", process: "ExampleApp" });
    await h.json("log_show", { last: "05m", process: "ExampleApp" });
  });
});

describe("dates", () => {
  it("normalizeDate adds seconds and keeps the forms log takes", () => {
    assert.equal(normalizeDate("2026-03-04 05:06"), "2026-03-04 05:06:00");
    assert.equal(normalizeDate("2026-03-04 05:06:07"), "2026-03-04 05:06:07");
    assert.equal(normalizeDate("2026-03-04 05:06+0130"), "2026-03-04 05:06:00+0130");
    assert.equal(normalizeDate("2026-03-04 05:06:07-0800"), "2026-03-04 05:06:07-0800");
    assert.equal(normalizeDate("2026-03-04"), "2026-03-04");
    assert.equal(normalizeDate("2028-02-29"), "2028-02-29");
  });

  it("refuses other forms and dates that don't exist", () => {
    for (const s of ["2026-03-04T05:06:07", "2026-03-04 05:06:07 +0100", "2026-03-04+0100", "2026-3-4", "yesterday", ""]) {
      assert.throws(() => normalizeDate(s), /Can't read the time/, s);
      assert.equal(isValidDate(s), false, s);
    }
    for (const s of ["2026-02-30 01:30:00", "2027-02-29", "2026-12-11 25:61", "2026-12-11 23:59:60", "2026-12-11 01:00+1500"]) {
      assert.throws(() => normalizeDate(s), /No such date or time/, s);
      assert.equal(isValidDate(s), false, s);
    }
  });

  it("dateMs reads local time, or the offset when there is one", () => {
    assert.equal(dateMs("2026-03-04 05:06"), new Date(2026, 2, 4, 5, 6, 0).getTime());
    assert.equal(dateMs("2026-03-04"), new Date(2026, 2, 4).getTime());
    assert.equal(dateMs("2026-03-04 05:06:07+0130"), Date.UTC(2026, 2, 4, 3, 36, 7));
    assert.equal(dateMs("2026-03-04 05:06:07-0800"), Date.UTC(2026, 2, 4, 13, 6, 7));
  });

  it("checkTimeRange refuses a start after the end", () => {
    assert.throws(() => checkTimeRange("2026-03-04 02:00", "2026-03-04 01:59:59"), /`start` \(2026-03-04 02:00\) is after `end`/);
    checkTimeRange("2026-03-04", "2026-03-04 00:00:00");
    checkTimeRange("2026-03-04 01:00:00-0100", "2026-03-04 02:30:00+0000");
    checkTimeRange("2026-03-04 01:00", undefined);
    checkTimeRange(undefined, "2026-03-04 01:00");
  });
});

describe("raw predicates", () => {
  it("must balance outside quoted strings", () => {
    assert.match(predicateBalanceProblem('process == "a") OR (process == "b"') ?? "", /no matching/);
    assert.match(predicateBalanceProblem("(process == 1") ?? "", /isn't closed/);
    assert.match(predicateBalanceProblem('process == "a') ?? "", /double quote isn't closed/);
    assert.match(predicateBalanceProblem('eventMessage == "a\\\\") OR ("b"') ?? "", /no matching/);
    assert.equal(predicateBalanceProblem('eventMessage CONTAINS "a)\\"(" AND (process == "b")'), undefined);
    assert.equal(predicateBalanceProblem("eventMessage CONTAINS 'a)('"), undefined);
    assert.throws(() => buildPredicate({ process: "a", predicate: 'x == 1) OR (y == 2' }), /no matching/);
  });

  it("are refused before log runs, and balanced ones are AND-ed in parentheses", async () => {
    const before = logRuns();
    assert.match(await h.error("log_show", { process: "ExampleApp", predicate: 'process == "x") OR (process == "y"' }), /no matching/);
    assert.match(await h.error("log_summary", { predicate: "(messageType == error" }), /isn't closed/);
    assert.match(await h.error("save_search", { name: "broken", predicate: 'a == 1) OR (b == "2"' }), /no matching/);
    assert.equal(logRuns(), before);
    const r = await h.json("log_show", { process: "ExampleApp", predicate: 'eventMessage CONTAINS "a)("' });
    assert.equal(str(r, "predicate"), 'process == "ExampleApp" AND (eventMessage CONTAINS "a)(")');
  });
});

describe("integer filters", () => {
  it("pid is 0-99999 and the IDs start at 1, without the ±2^53 lower bound", async () => {
    const { tools } = await h.client.listTools();
    const show = tools.find((t) => t.name === "log_show");
    assert.ok(show);
    const props = show.inputSchema.properties;
    assert.ok(isRecord(props));
    assert.deepEqual({ min: obj(props, "pid").minimum, max: obj(props, "pid").maximum }, { min: 0, max: 99999 });
    assert.equal(obj(props, "thread_id").minimum, 1);
    assert.equal(obj(props, "activity_id").minimum, 1);
    await h.error("log_show", { pid: -1 });
    await h.error("log_show", { thread_id: 0 });
    await h.error("log_show", { activity_id: 0 });
    await h.json("log_show", { pid: 0 });
  });
});

describe("saved searches", () => {
  it("source names can't be empty", async () => {
    assert.match(await h.error("log_show", { saved_search: "" }), /saved_search can't be empty/);
    assert.match(await h.error("save_search", { name: "", process: "x" }), /name can't be empty/);
    assert.match(await h.error("delete_saved_search", { name: "" }), /name can't be empty/);
    assert.match(await h.error("save_search", { name: "__proto__", process: "x" }), /reserved/);
  });

  it("save_search with saved_search stores the merged filters", async () => {
    await h.json("save_search", {
      name: "parent",
      process: "ExampleApp",
      subsystem: "com.example.app",
      exclude: { category: ["noise"] },
      predicate: "messageType == error",
    });
    const child = await h.json("save_search", {
      name: "child",
      saved_search: "parent",
      process: "ExampleHelper",
      exclude: { category: ["chatter"] },
      predicate: 'category == "ui"',
    });
    assert.equal(
      str(child, "predicate"),
      'process == "ExampleHelper" AND subsystem == "com.example.app" AND NOT category == "noise" AND NOT category == "chatter" AND ((messageType == error) AND (category == "ui"))',
    );
    // Copied at save time: changing the parent later doesn't change the child.
    await h.json("save_search", { name: "parent", process: "OtherDaemon" });
    const file = parseObject(await fs.readFile(h.savedFile, "utf8"));
    assert.deepEqual(obj(file, "child"), {
      process: "ExampleHelper",
      subsystem: "com.example.app",
      exclude: { category: ["noise", "chatter"] },
      predicate: '(messageType == error) AND (category == "ui")',
    });
    assert.match(await h.error("save_search", { name: "orphan", saved_search: "no-such", process: "x" }), /No saved search "no-such"/);
    assert.equal(Object.hasOwn(parseObject(await fs.readFile(h.savedFile, "utf8")), "orphan"), false);
    for (const name of ["parent", "child"]) await h.json("delete_saved_search", { name });
  });

  it("mergeFilters: a direct value replaces the saved one; predicates AND, excludes merge", () => {
    assert.deepEqual(mergeFilters({ process: "a", pid: 1, exclude: { process: ["x"] } }, { process: "b", exclude: { process: ["x", "y"] } }), {
      process: "b",
      pid: 1,
      exclude: { process: ["x", "y"], subsystem: undefined, category: undefined, library: undefined, message_contains: undefined },
    });
  });
});
