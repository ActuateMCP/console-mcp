/**
 * Regression tests for the README and package metadata: what the README promises must match
 * the tools the server actually registers, the environment variables it reads, and how
 * recording sessions behave.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { isRecord, objs, str } from "./helpers/json.js";
import { type Harness, ROOT, startHarness } from "./helpers/server.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let h: Harness;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.close();
});

async function readme(): Promise<string> {
  return fs.readFile(path.join(ROOT, "README.md"), "utf8");
}

async function srcFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await srcFiles(p)));
    else if (e.name.endsWith(".ts")) out.push(p);
  }
  return out;
}

describe("README matches the server", () => {
  it("documents every tool, and only tools that exist", async () => {
    const tools = (await h.client.listTools()).tools.map((t) => t.name).sort();
    const doc = await readme();
    const table = doc.slice(doc.indexOf("## Tools"), doc.indexOf("Entries are returned"));
    const documented = [...new Set([...table.matchAll(/^\| `([a-z_]+)`(?: \/ `([a-z_]+)`)?(?: \/ `([a-z_]+)`)? \|/gm)]
      .flatMap((m) => [m[1], m[2], m[3]])
      .filter((x): x is string => x !== undefined))].sort();
    assert.deepEqual(documented, tools);
  });

  it("documents every CONSOLE_MCP_ environment variable the server reads", async () => {
    const used = new Set<string>();
    for (const f of await srcFiles(path.join(ROOT, "src"))) {
      for (const m of (await fs.readFile(f, "utf8")).matchAll(/process\.env\.(CONSOLE_MCP_[A-Z0-9_]+)/g)) used.add(m[1]);
    }
    assert.ok(used.size > 0);
    const doc = await readme();
    const env = doc.slice(doc.indexOf("## Environment overrides"), doc.indexOf("## Example predicates"));
    for (const v of used) assert.ok(env.includes(`\`${v}\``), `${v} is not documented`);
  });

  it("names log_stream_list's counters as the server returns them", async () => {
    const doc = await readme();
    const row = doc.split("\n").find((l) => l.startsWith("| `log_stream_list`"));
    assert.ok(row !== undefined);
    const s = str(await h.json("log_stream_start", { process: "Exits" }), "session_id");
    try {
      const listed = objs(await h.json("log_stream_list"), "sessions").find((x) => x.session_id === s);
      assert.ok(listed !== undefined);
      for (const key of ["received", "delivered", "unread", "dropped"]) {
        assert.ok(key in listed, `log_stream_list has no ${key}`);
        assert.ok(row.includes(`\`${key}\``), `README's log_stream_list row doesn't name ${key}`);
      }
    } finally {
      await h.call("log_stream_stop", { session_id: s });
    }
  });

  it("ended sessions count toward the 8-session limit until log_stream_stop, as the README says", async () => {
    assert.match(await readme(), /still counts toward the 8 until you call `log_stream_stop`/);
    const ids: string[] = [];
    try {
      for (let i = 0; i < 8; i++) ids.push(str(await h.json("log_stream_start", { process: "Exits" }), "session_id"));
      // The fake `log stream` for "Exits" prints three lines and exits, ending each session by itself.
      const deadline = Date.now() + 10_000;
      for (;;) {
        const running = objs(await h.json("log_stream_list"), "sessions").filter((x) => x.running === true);
        if (running.length === 0) break;
        assert.ok(Date.now() < deadline, `${running.length} sessions still running`);
        await sleep(50);
      }
      assert.match(await h.error("log_stream_start", { process: "Exits" }), /Too many sessions \(8, 0 running\)/);
      await h.json("log_stream_stop", { session_id: ids[0] });
      ids.shift();
      ids.push(str(await h.json("log_stream_start", { process: "Exits" }), "session_id"));
    } finally {
      for (const id of ids) await h.call("log_stream_stop", { session_id: id });
    }
  });
});

describe("package metadata", () => {
  it("bin and main point at the compiled entry point, and the package ships dist, README and LICENSE", async () => {
    const pkg: unknown = JSON.parse(await fs.readFile(path.join(ROOT, "package.json"), "utf8"));
    assert.ok(isRecord(pkg));
    const bin = pkg.bin;
    assert.ok(isRecord(bin));
    assert.equal(bin["console-mcp"], "dist/index.js");
    assert.equal(pkg.main, "dist/index.js");
    assert.deepEqual(pkg.files, ["dist", "README.md", "LICENSE"]);
    const tsconfig: unknown = JSON.parse(await fs.readFile(path.join(ROOT, "tsconfig.json"), "utf8"));
    assert.ok(isRecord(tsconfig) && isRecord(tsconfig.compilerOptions));
    assert.equal(tsconfig.compilerOptions.outDir, "dist");
    assert.equal(tsconfig.compilerOptions.rootDir, "src");
    const entry = await fs.readFile(path.join(ROOT, "src", "index.ts"), "utf8");
    assert.ok(entry.startsWith("#!/usr/bin/env node\n"), "the bin entry needs a node shebang");
  });
});
