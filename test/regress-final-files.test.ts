/**
 * Regression tests for read_log_file's `regex` and `case_sensitive` options.
 * All data is synthetic and written to the harness's temp folders.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { num, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

let h: Harness;
let root: string;
const MIXED = "started\nError: first\nERR second\nerror third\nall fine\n";

before(async () => {
  h = await startHarness();
  root = h.logRoots[0];
  await fs.writeFile(path.join(root, "mixed.log"), MIXED);
  await fs.writeFile(path.join(root, "mixed.log.gz"), gzipSync(Buffer.from(MIXED.replace(/\n/g, "\r\n"))));
});
after(async () => {
  await h.close();
});

const lines = (r: Record<string, unknown>) => objs(r, "matches").map((m) => num(m, "line"));

describe("read_log_file: regex and case_sensitive", () => {
  it("matches a regex, case-insensitively by default, and echoes how it matched", async () => {
    for (const name of ["mixed.log", "mixed.log.gz"]) {
      const r = await h.json("read_log_file", { path: path.join(root, name), contains: "^err(or)?\\b", regex: true });
      assert.deepEqual(r.match, { contains: "^err(or)?\\b", regex: true, case_sensitive: false });
      assert.deepEqual(lines(r), [2, 3, 4], name);
      assert.equal(r.hint, undefined);
    }
    const cs = await h.json("read_log_file", { path: path.join(root, "mixed.log"), contains: "^E", regex: true, case_sensitive: true });
    assert.deepEqual(lines(cs), [2, 3]);
  });

  it("matches a plain substring case-sensitively when asked", async () => {
    const r = await h.json("read_log_file", { path: path.join(root, "mixed.log"), contains: "Err", case_sensitive: true });
    assert.deepEqual(r.match, { contains: "Err", regex: false, case_sensitive: true });
    assert.deepEqual(objs(r, "matches"), [{ line: 2, text: "Error: first" }]);
    const any = await h.json("read_log_file", { path: path.join(root, "mixed.log"), contains: "Err" });
    assert.deepEqual(lines(any), [2, 3, 4]);
  });

  it("hints when nothing matched", async () => {
    const file = path.join(root, "mixed.log");
    const cs = await h.json("read_log_file", { path: file, contains: "error:", case_sensitive: true });
    assert.equal(num(cs, "total_matches"), 0);
    assert.match(str(cs, "hint"), /case_sensitive: false/);
    const literal = await h.json("read_log_file", { path: file, contains: "error|ERR" });
    assert.match(str(literal, "hint"), /regex: true/);
    const plain = await h.json("read_log_file", { path: file, contains: "failure" });
    assert.match(str(plain, "hint"), /regex: true/);
  });

  it("rejects an invalid regex", async () => {
    assert.match(await h.error("read_log_file", { path: path.join(root, "mixed.log"), contains: "(", regex: true }), /Invalid regex in `contains`/);
  });

  it("tests only the first 64K characters of a line with a regex", async () => {
    const file = path.join(root, "longline.log");
    await fs.writeFile(file, "x".repeat(70_000) + "TAIL\nshort TAIL\n");
    const re = await h.json("read_log_file", { path: file, contains: "TAIL$", regex: true });
    assert.deepEqual(lines(re), [2]);
    const plain = await h.json("read_log_file", { path: file, contains: "TAIL" });
    assert.deepEqual(lines(plain), [1, 2]);
  });

  it("keeps line numbers right across regex batches", async () => {
    const file = path.join(root, "many.log");
    const all = Array.from({ length: 12_000 }, (_, i) => (i % 1000 === 999 ? `Needle-${i}` : `filler ${i}`));
    await fs.writeFile(file, all.join("\n") + "\n");
    const r = await h.json("read_log_file", { path: file, contains: "needle-\\d+", regex: true, max_lines: 100 });
    assert.equal(num(r, "lines"), 12_000);
    assert.equal(num(r, "total_matches"), 12);
    for (const m of objs(r, "matches")) assert.equal(m.text, all[num(m, "line") - 1]);
  });

  it("stops a catastrophically backtracking regex after the time budget", async () => {
    const file = path.join(root, "backtrack.log");
    await fs.writeFile(file, `aaa\n${"a".repeat(40)}!\naaaa\n`);
    const t0 = Date.now();
    const r = await h.json("read_log_file", { path: file, contains: "^(a+)+$", regex: true }, 30_000);
    assert.ok(Date.now() - t0 < 20_000);
    assert.equal(r.stopped_early, true);
    assert.match(str(r, "reason"), /lines 1–1 /);
    assert.equal(num(r, "lines"), 1);
    assert.deepEqual(lines(r), [1]);
    assert.ok((await h.json("list_log_files", { path_contains: "backtrack" })).files, "server still answers");
  });
});
