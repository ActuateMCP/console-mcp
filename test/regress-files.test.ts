/**
 * Regression tests for log files (read_log_file), NSPredicate quoting and saved searches.
 * All data is synthetic and written to the harness's temp folders.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { buildPredicate, q } from "../src/core/filters.js";
import { MAX_MSG_CHARS } from "../src/core/config.js";
import { num, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

let h: Harness;
let root: string;

before(async () => {
  h = await startHarness();
  root = h.logRoots[0];
});
after(async () => {
  await h.close();
});

async function readText(args: Record<string, unknown>): Promise<string> {
  const r = await h.call("read_log_file", args);
  assert.equal(r.isError, false, r.text);
  return r.text;
}

/** The "showing bytes A–B" range and the body of a read_log_file page. */
function page(t: string): { start: number; end: number; body: string } {
  const m = /showing bytes (\d+)–(\d+)/.exec(t);
  assert.ok(m, t.slice(0, 200));
  return { start: Number(m[1]), end: Number(m[2]), body: t.slice(t.indexOf("\n\n") + 2) };
}

describe("read_log_file: multi-byte characters at page edges", () => {
  const content = "é€😀 line\n".repeat(300);

  for (const gz of [false, true]) {
    it(`never splits a character and pages back to the whole file (${gz ? ".gz" : "plain"})`, async () => {
      const file = path.join(root, gz ? "mb.log.gz" : "mb.log");
      await fs.writeFile(file, gz ? gzipSync(Buffer.from(content)) : content);
      let offset = 1; // inside the first character
      let joined = "";
      for (;;) {
        const p = page(await readText({ path: file, offset, max_bytes: 1001 }));
        assert.ok(!p.body.includes("�"), `replacement character at offset ${offset}`);
        joined += p.body;
        if (p.end >= Buffer.byteLength(content)) break;
        offset = p.end;
      }
      assert.equal(joined, content.slice(1)); // "é" is 2 bytes, so the page starts after it
      const tail = page(await readText({ path: file, max_bytes: 1001 }));
      assert.ok(!tail.body.includes("�"));
      assert.ok(content.endsWith(tail.body));
    });
  }
});

describe("read_log_file: contains", () => {
  it("survives a .gz that expands to one enormous line (used to crash the server)", async () => {
    const file = path.join(root, "oneline.log.gz");
    const member = gzipSync(Buffer.alloc(100 * 1024 * 1024, 0x61));
    // Concatenated gzip members decompress as one stream: ~700 MB with no line break.
    await fs.writeFile(file, Buffer.concat(Array.from({ length: 7 }, () => member)));
    const r = await h.json("read_log_file", { path: file, contains: "zz" }, 120_000);
    assert.equal(num(r, "lines"), 1);
    assert.equal(num(r, "total_matches"), 0);
    assert.ok((await h.json("list_log_files", { path_contains: "oneline" })).files, "server still answers");
  });

  it("finds a match past the kept part of a long line, and splits on \\n, \\r\\n and \\r", async () => {
    const file = path.join(root, "long.log");
    const long = "x".repeat(MAX_MSG_CHARS * 3) + "NEEDLE";
    await fs.writeFile(file, `first\r\n${long}\nthird needle\rfourth\n\nsixth NEEDLE`);
    const r = await h.json("read_log_file", { path: file, contains: "needle" });
    assert.equal(num(r, "lines"), 6);
    const m = objs(r, "matches");
    assert.deepEqual(m.map((x) => x.line), [2, 3, 6]);
    assert.equal(str(m[0], "text"), "x".repeat(MAX_MSG_CHARS) + "…[truncated]");
    assert.equal(str(m[1], "text"), "third needle");
    assert.equal(str(m[2], "text"), "sixth NEEDLE");
  });

  it("matches across chunk boundaries and keeps multi-byte characters whole", async () => {
    const file = path.join(root, "chunks.log");
    // Big enough to span several read chunks; the needle and the characters fall on chunk edges somewhere.
    const lines = Array.from({ length: 20_000 }, (_, i) => `ünïcødé €${i} ${i % 1000 === 999 ? "Boundary-Needle" : "filler"}`);
    await fs.writeFile(file, lines.join("\n") + "\n");
    const r = await h.json("read_log_file", { path: file, contains: "boundary-needle", max_lines: 100 });
    assert.equal(num(r, "lines"), 20_000);
    assert.equal(num(r, "total_matches"), 20);
    for (const m of objs(r, "matches")) assert.equal(m.text, lines[num(m, "line") - 1]);
  });
});

describe("read_log_file: .gz handling", () => {
  it("closes the file when the decompressed size limit stops a read", async () => {
    const file = path.join(root, "huge.log.gz");
    await fs.writeFile(file, gzipSync(Buffer.alloc(300 * 1024 * 1024, 0x61)));
    assert.match(await h.error("read_log_file", { path: file }, 60_000), /Decompressed file is over/);
    await new Promise((r) => setTimeout(r, 300));
    let holders = "";
    try {
      holders = execFileSync("lsof", ["-t", file]).toString();
    } catch {
      // lsof exits 1 when no process has the file open.
    }
    assert.equal(holders, "", "the server kept the .gz file open");
  });

  it("refuses a .gz whose content is binary", async () => {
    const file = path.join(root, "data.bin.gz");
    await fs.writeFile(file, gzipSync(Buffer.from([0x41, 0x00, 0x01, 0x02, 0x00])));
    assert.match(await h.error("read_log_file", { path: file }), /is a binary file/);
    assert.match(await h.error("read_log_file", { path: file, contains: "a" }), /is a binary file/);
  });
});

describe("NSPredicate quoting", () => {
  it("escapes line breaks, which `log` rejects inside a string literal", () => {
    assert.equal(q("a\nb\r\nc"), '"a\\nb\\r\\nc"');
    assert.equal(buildPredicate({ message_contains: "x\ny" }), 'eventMessage CONTAINS[c] "x\\ny"');
    assert.equal(buildPredicate({ exclude: { process: ['p"\n'] } }), 'NOT process == "p\\"\\n"');
  });
});

describe("saved searches", () => {
  it("concurrent saves all land, with no temp files left behind", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `search ${i}`);
    const results = await Promise.all(names.map((name, i) => h.call("save_search", { name, process: `Proc${i}` })));
    for (const r of results) assert.equal(r.isError, false, r.text);
    const list = await h.json("list_saved_searches");
    assert.deepEqual(objs(list, "searches").map((s) => s.name).sort(), [...names].sort());
    const dir = await fs.readdir(path.dirname(h.savedFile));
    assert.deepEqual(dir, [path.basename(h.savedFile)]);
    await Promise.all(names.map((name) => h.json("delete_saved_search", { name })));
    assert.deepEqual((await h.json("list_saved_searches")).searches, []);
  });

  it("adds direct exclusions to the saved search's exclusions instead of replacing them", async () => {
    await h.json("save_search", { name: "quiet", process: "ExampleApp", exclude: { message_contains: ["noise"] } });
    const r = await h.json("log_show", { saved_search: "quiet", exclude: { message_contains: ["chatter"], category: ["ui"] } });
    assert.equal(
      r.predicate,
      'process == "ExampleApp" AND NOT category == "ui" AND NOT eventMessage CONTAINS[c] "noise" AND NOT eventMessage CONTAINS[c] "chatter"',
    );
    await h.json("delete_saved_search", { name: "quiet" });
  });

  it("names the file when it isn't valid JSON", async () => {
    await fs.writeFile(h.savedFile, "{not json");
    const e = await h.error("list_saved_searches");
    assert.ok(e.includes(h.savedFile) && /is not a valid saved-searches file/.test(e), e);
    await fs.rm(h.savedFile);
  });

  it("does not overwrite a saved-searches file it can't read", async () => {
    const original = JSON.stringify({ keep: { process: "Kept" } });
    await fs.writeFile(h.savedFile, original);
    await fs.chmod(h.savedFile, 0o000);
    try {
      await h.error("save_search", { name: "new", process: "New" });
    } finally {
      await fs.chmod(h.savedFile, 0o600);
    }
    assert.equal(await fs.readFile(h.savedFile, "utf8"), original);
    await fs.rm(h.savedFile);
    assert.ok(!existsSync(h.savedFile));
  });
});
