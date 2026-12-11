/**
 * Regression tests for crash-report bugs: dSYM discovery, symbolication error messages,
 * symlinks in report folders and name collisions in the Trash.
 * Symbolication runs against a fake `xcrun` (a shell script in a temp folder), so no Xcode is needed.
 */
import assert from "node:assert/strict";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { objs } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

const UUID = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";

// dwarfdump stops at the first file it can't read, like the real one. atos resolves every
// address, except for a debug file under a "Silent" dSYM, where it exits 3 without output.
const FAKE_XCRUN = `#!/bin/sh
tool="$1"; shift
case "$tool" in
dwarfdump)
  shift
  for f in "$@"; do
    case "$f" in
      *.dSYM) echo "UUID: ${UUID} (arm64) $f/Contents/Resources/DWARF/ExampleApp" ;;
      *) echo "error: $f: The file was not recognized as a valid object file" >&2; exit 1 ;;
    esac
  done ;;
atos)
  file="$4"; shift 6
  case "$file" in *Silent.dSYM*) exit 3 ;; esac
  for a in "$@"; do echo "exampleFunction (in ExampleApp) + 4"; done ;;
*) exit 72 ;;
esac
`;

function ips(): string {
  const header = JSON.stringify({ bug_type: "309", name: "ExampleApp" });
  const body = {
    cpuType: "ARM-64",
    procName: "ExampleApp",
    threads: [{ triggered: true, frames: [{ imageIndex: 0, imageOffset: 100 }, { imageIndex: 0, imageOffset: 200 }] }],
    usedImages: [{ base: 4294967296, size: 16384, uuid: UUID, name: "ExampleApp", path: "/Applications/ExampleApp.app/Contents/MacOS/ExampleApp", arch: "arm64" }],
  };
  return header + "\n" + JSON.stringify(body, null, 2) + "\n";
}

describe("symbolication with a fake xcrun", () => {
  let dir: string;
  let symbolicateIps: typeof import("../src/core/symbolicate.js").symbolicateIps;

  before(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "console-mcp-regress-")));
    const xcrun = path.join(dir, "xcrun");
    await fs.writeFile(xcrun, FAKE_XCRUN);
    await fs.chmod(xcrun, 0o755);
    await fs.writeFile(path.join(dir, "notes.txt"), "not a Mach-O\n");
    await fs.mkdir(path.join(dir, "ExampleApp.dSYM"));
    await fs.mkdir(path.join(dir, "Silent.dSYM"));
    process.env.CONSOLE_MCP_XCRUN = xcrun; // read when the module loads
    ({ symbolicateIps } = await import("../src/core/symbolicate.js"));
  });
  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("finds a dSYM listed after a file dwarfdump can't read", async () => {
    const r = await symbolicateIps(ips(), { spotlight: false, dsymPaths: [path.join(dir, "notes.txt"), path.join(dir, "ExampleApp.dSYM")] });
    assert.equal(r.images[0]?.status, "symbolicated", JSON.stringify(r.images));
    assert.ok(r.text.includes('"symbol" : "exampleFunction"'));
  });

  it("names the file dwarfdump couldn't read when nothing matched", async () => {
    const r = await symbolicateIps(ips(), { spotlight: false, dsymPaths: [path.join(dir, "notes.txt")] });
    assert.equal(r.images[0]?.status, "no_dsym");
    assert.match(r.images[0]?.error ?? "", /dwarfdump failed on .*notes\.txt: .*not recognized/);
  });

  it("gives a short error, not the whole command line, when a tool fails silently", async () => {
    const r = await symbolicateIps(ips(), { spotlight: false, dsymPaths: [path.join(dir, "Silent.dSYM")] });
    assert.equal(r.images[0]?.status, "failed");
    const error = r.images[0]?.error ?? "";
    assert.match(error, /atos exited with code 3/);
    assert.doesNotMatch(error, /Command failed|0x100000064/);
    assert.equal(r.text, ips(), "the report is unchanged");
  });
});

describe("crash report files", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });

  it("doesn't list or read symlinks in a report folder", async () => {
    await fs.writeFile(path.join(h.outside, "secret.txt"), "outside the report folders\n");
    await fs.symlink(path.join(h.outside, "secret.txt"), path.join(h.reports, "Linked.ips"));
    const r = await h.json("list_crash_reports", {});
    assert.ok(!objs(r, "reports").some((x) => x.name === "Linked.ips"));
    assert.match(await h.error("read_crash_report", { name: "Linked.ips", format: "raw" }), /No report named Linked\.ips/);
    assert.match(await h.error("trash_crash_report", { name: "Linked.ips" }), /No report named Linked\.ips/);
  });

  it("trash_crash_report doesn't overwrite a dangling symlink in the Trash", async () => {
    await fs.symlink(path.join(h.dir, "does-not-exist"), path.join(h.trash, "Dangling.ips"));
    await fs.writeFile(path.join(h.reports, "Dangling.ips"), "report\n");
    const r = await h.json("trash_crash_report", { name: "Dangling.ips" });
    assert.equal(r.to, path.join(h.trash, "Dangling 2.ips"));
    assert.equal((await fs.lstat(path.join(h.trash, "Dangling.ips"))).isSymbolicLink(), true);
    assert.equal(await fs.readFile(path.join(h.trash, "Dangling 2.ips"), "utf8"), "report\n");
    assert.ok(!existsSync(path.join(h.reports, "Dangling.ips")));
  });
});
