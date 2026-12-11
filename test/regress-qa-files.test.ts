/**
 * Regression tests from pre-publication QA of the log-file tools: offsets past the end, the regex
 * time-out wording, .bz2 files, binary files in listings, symlinks leading out of a log folder, and
 * empty-string arguments. All data is synthetic and written to the harness's temp folders.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { num, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

let h: Harness;
let root: string;
const TEXT = "alpha one\nbeta ERROR two\ngamma three\n";

const bzip2 = (data: string | Buffer): Buffer => execFileSync("/usr/bin/bzip2", ["-c"], { input: data, maxBuffer: 64 * 1024 * 1024 });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

before(async () => {
  h = await startHarness();
  root = h.logRoots[0];
  await fs.writeFile(path.join(root, "plain.log"), TEXT);
  await fs.writeFile(path.join(root, "empty.log"), "");
  await fs.writeFile(path.join(root, "rotated.log.0.gz"), gzipSync(Buffer.from(TEXT)));
  await fs.writeFile(path.join(root, "rotated.log.0.bz2"), bzip2(TEXT));
  await fs.writeFile(path.join(root, "notbz.log.1.bz2"), "this is not bzip2 data\n");
  await fs.writeFile(path.join(root, "data.bin.bz2"), bzip2(Buffer.from([0x41, 0x00, 0x42, 0x0a])));
  await fs.writeFile(path.join(root, "store.asl"), Buffer.from([0x41, 0x53, 0x4c, 0x00, 0x01, 0x02]));
});
after(async () => {
  await h.close();
});

describe("read_log_file: offsets past the end", () => {
  it("says the offset is past the end and gives the size, for plain and compressed files", async () => {
    const plain = await h.error("read_log_file", { path: path.join(root, "plain.log"), offset: 99_999_999 });
    assert.match(plain, /offset 99999999 is past the end of the file \(37 bytes\); use an offset of 0–36/);
    assert.match(await h.error("read_log_file", { path: path.join(root, "plain.log"), offset: 37 }), /past the end/);
    for (const name of ["rotated.log.0.gz", "rotated.log.0.bz2"]) {
      const t = await h.error("read_log_file", { path: path.join(root, name), offset: 1000 });
      assert.match(t, /offset 1000 is past the end of the file \(37 bytes uncompressed\)/, name);
    }
  });

  it("still reads the last byte, and an empty file from offset 0", async () => {
    const r = await h.call("read_log_file", { path: path.join(root, "plain.log"), offset: 36 });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /showing bytes 36–37; previous: offset 0\)/);
    const empty = await h.call("read_log_file", { path: path.join(root, "empty.log"), offset: 0 });
    assert.equal(empty.isError, false, empty.text);
    assert.match(empty.text, /\(0 bytes, showing bytes 0–0\)/);
  });
});

describe("read_log_file: .bz2", () => {
  const bz = () => path.join(root, "rotated.log.0.bz2");

  it("reads the tail, a page and matching lines", async () => {
    const tail = await h.call("read_log_file", { path: bz() });
    assert.equal(tail.isError, false, tail.text);
    assert.ok(tail.text.startsWith(`# ${bz()} (37 bytes uncompressed, showing bytes 0–37)\n\n`), tail.text);
    assert.ok(tail.text.endsWith(TEXT));
    const page = await h.call("read_log_file", { path: bz(), offset: 10, max_bytes: 1000 });
    assert.match(page.text, /showing bytes 10–37; previous: offset 0\)\n\nbeta ERROR two\n/);
    const r = await h.json("read_log_file", { path: bz(), contains: "error" });
    assert.deepEqual(objs(r, "matches"), [{ line: 2, text: "beta ERROR two" }]);
  });

  it("reports a .bz2 that isn't bzip2, and one whose content is binary", async () => {
    const bad = path.join(root, "notbz.log.1.bz2");
    assert.match(await h.error("read_log_file", { path: bad }), /Couldn't decompress .*bzip2/);
    assert.match(await h.error("read_log_file", { path: bad, contains: "x" }), /Couldn't decompress/);
    const bin = path.join(root, "data.bin.bz2");
    assert.match(await h.error("read_log_file", { path: bin }), /is a binary file/);
    assert.match(await h.error("read_log_file", { path: bin, contains: "a" }), /is a binary file/);
  });

  it("explains a regex time-out on line 1 and stops bzip2 when it stops reading", async () => {
    const file = path.join(root, "backtrack.log.0.bz2");
    // A catastrophic first line, then enough data that bzip2 is still writing when matching stops.
    const filler = Array.from({ length: 400_000 }, (_, i) => `filler ${i}`).join("\n");
    await fs.writeFile(file, bzip2(`${"a".repeat(40)}!\n${filler}\n`));
    const r = await h.json("read_log_file", { path: file, contains: "^(a+)+$", regex: true }, 30_000);
    assert.equal(r.stopped_early, true);
    assert.equal(num(r, "lines"), 0);
    assert.match(str(r, "reason"), /budget on line 1; no line was searched in full\./);
    let left = "";
    for (let i = 0; i < 40; i++) {
      left = spawnSync("/usr/bin/pgrep", ["-f", file], { encoding: "utf8" }).stdout.trim();
      if (!left) break;
      await sleep(50);
    }
    assert.equal(left, "", "bzip2 was left running");
  });
});

describe("list_log_files: binary files", () => {
  it("marks files read_log_file would refuse, but not text or compressed logs", async () => {
    const r = await h.json("list_log_files", { limit: 1000 });
    const byName = new Map(objs(r, "files").map((f) => [path.basename(str(f, "path")), f]));
    assert.equal(byName.get("store.asl")?.binary, true);
    for (const name of ["plain.log", "empty.log", "rotated.log.0.gz", "rotated.log.0.bz2"]) {
      assert.ok(byName.has(name), name);
      assert.equal(byName.get(name)?.binary, undefined, name);
    }
  });
});

describe("symlinks inside a log folder that point outside", () => {
  before(async () => {
    await fs.mkdir(path.join(h.outside, "dir"), { recursive: true });
    await fs.writeFile(path.join(h.outside, "dir", "private.log"), "outside line\n");
    await fs.symlink(path.join(h.outside, "dir", "private.log"), path.join(root, "link-out.log"));
    await fs.symlink(path.join(h.outside, "dir"), path.join(root, "linkdir"));
  });

  it("are refused, file or folder", async () => {
    for (const p of [path.join(root, "link-out.log"), path.join(root, "linkdir", "private.log")]) {
      assert.match(await h.error("read_log_file", { path: p }), /Not inside a log folder/, p);
      assert.match(await h.error("read_log_file", { path: p, contains: "outside" }), /Not inside a log folder/, p);
    }
  });

  it("are not listed or followed", async () => {
    const files = objs(await h.json("list_log_files", { limit: 1000 }), "files").map((f) => str(f, "path"));
    assert.ok(files.includes(path.join(root, "plain.log")));
    assert.ok(!files.some((f) => f.includes("link-out") || f.includes("linkdir") || f.includes("private.log")), files.join("\n"));
  });
});

describe("empty strings", () => {
  it("rejects an empty path", async () => {
    assert.match(await h.error("read_log_file", { path: "" }), /path must not be empty/);
  });

  it("treats an empty `contains` (or path_contains) as no filter", async () => {
    const r = await h.call("read_log_file", { path: path.join(root, "plain.log"), contains: "" });
    assert.equal(r.isError, false, r.text);
    assert.ok(r.text.startsWith(`# ${path.join(root, "plain.log")} (37 bytes, showing bytes 0–37)`), r.text);
    const all = await h.json("list_log_files", { limit: 1000 });
    const none = await h.json("list_log_files", { limit: 1000, path_contains: "" });
    assert.equal(num(none, "total"), num(all, "total"));
  });
});
