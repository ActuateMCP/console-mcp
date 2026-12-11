/**
 * Starts console-mcp (the build-test copy) over stdio in a throwaway environment:
 * fake `log` / `xcrun` / `pymobiledevice3` / `idevicesyslog` / `idevice_id`, temp report, log and saved-search folders,
 * and a temp HOME (so ~/.Trash is a temp folder too).
 */
import assert from "node:assert/strict";
import { existsSync, promises as fs, readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isRecord, type JsonObject, parseObject } from "./json.js";

/** Project root (this file runs from build-test/test/helpers/). */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const FIXTURES = path.join(ROOT, "test", "fixtures");
const SERVER_ENTRY = path.join(ROOT, "build-test", "src", "index.js");
const FAKE_JS = path.join(ROOT, "build-test", "test", "fakes", "fake.js");

export interface ToolText {
  isError: boolean;
  text: string;
}

export interface Harness {
  /** Temp root holding everything below. */
  dir: string;
  home: string;
  trash: string;
  reports: string;
  logRoots: [string, string];
  outside: string;
  savedFile: string;
  client: Client;
  /** Server stderr so far. */
  stderr(): string;
  call(name: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<ToolText>;
  /** Call a tool that must succeed and return JSON. */
  json(name: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<JsonObject>;
  /** Call a tool that must fail; returns the error text. */
  error(name: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<string>;
  /** argv of every run of a fake with this role, in order. */
  calls(role: "log" | "xcrun" | "pymobiledevice3" | "idevicesyslog" | "idevice_id"): string[][];
  /** Fake processes that are still running. */
  alivePids(): number[];
  /** Disconnect, check that no fake is left running, and delete the temp folder. */
  close(): Promise<void>;
}

export interface HarnessOptions {
  /** Use the real /usr/bin/log instead of the fake. */
  realLog?: boolean;
  /** Use the real xcrun / idevicesyslog and HOME (for optional device tests). */
  realDevices?: boolean;
  /** Read devices through the fake pymobiledevice3 (otherwise it is turned off, so idevicesyslog is used). */
  pmd3?: boolean;
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return isRecord(e) && e.code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function toolText(result: unknown): ToolText {
  assert.ok(isRecord(result), "tool result is not an object");
  const content = result.content;
  assert.ok(Array.isArray(content), "tool result has no content array");
  const text = content
    .filter(isRecord)
    .map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : ""))
    .join("");
  return { isError: result.isError === true, text };
}

export async function startHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "console-mcp-test-")));
  const bin = path.join(dir, "bin");
  const state = path.join(dir, "state");
  const home = path.join(dir, "home");
  const trash = path.join(home, ".Trash");
  const reports = path.join(dir, "reports");
  const logRoots: [string, string] = [path.join(dir, "logs1"), path.join(dir, "logs2")];
  const outside = path.join(dir, "outside");
  const savedFile = path.join(dir, "saved", "searches.json");
  for (const d of [bin, state, trash, reports, ...logRoots, outside]) await fs.mkdir(d, { recursive: true });
  for (const name of await fs.readdir(path.join(FIXTURES, "reports"))) {
    await fs.copyFile(path.join(FIXTURES, "reports", name), path.join(reports, name));
  }
  for (const role of ["log", "xcrun", "pymobiledevice3", "idevicesyslog", "idevice_id"]) {
    const p = path.join(bin, role);
    await fs.writeFile(p, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(FAKE_JS)} ${role} "$@"\n`);
    await fs.chmod(p, 0o755);
  }

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("CONSOLE_MCP_")) env[k] = v;
  Object.assign(env, {
    CONSOLE_MCP_REPORT_DIRS: reports,
    CONSOLE_MCP_LOG_DIRS: logRoots.join(":"),
    CONSOLE_MCP_SAVED_SEARCHES: savedFile,
    FAKE_FIXTURES: FIXTURES,
    FAKE_STATE: state,
  });
  if (!opts.realLog) env.CONSOLE_MCP_LOG_BIN = path.join(bin, "log");
  if (!opts.realDevices) {
    env.CONSOLE_MCP_XCRUN = path.join(bin, "xcrun");
    env.CONSOLE_MCP_IDEVICE_DIR = bin;
    env.HOME = home;
    // A pymobiledevice3 on this machine's PATH must not stand in for the fakes.
    env.CONSOLE_MCP_PMD3 = opts.pmd3 ? path.join(bin, "pymobiledevice3") : "off";
  }

  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER_ENTRY], env, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
  const client = new Client({ name: "console-mcp-tests", version: "0.0.0" });
  await client.connect(transport);

  const pidsDir = path.join(state, "pids");
  const alivePids = () =>
    existsSync(pidsDir) ? readdirSync(pidsDir).map(Number).filter((p) => Number.isInteger(p) && alive(p)) : [];

  const call = async (name: string, args: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<ToolText> => {
    try {
      return toolText(await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs }));
    } catch (e) {
      // Argument validation failures may surface as protocol errors.
      return { isError: true, text: e instanceof Error ? e.message : String(e) };
    }
  };

  let closed = false;
  return {
    dir,
    home,
    trash,
    reports,
    logRoots,
    outside,
    savedFile,
    client,
    stderr: () => stderr,
    call,
    async json(name, args, timeoutMs) {
      const r = await call(name, args, timeoutMs);
      assert.equal(r.isError, false, `${name} failed: ${r.text}`);
      return parseObject(r.text);
    },
    async error(name, args, timeoutMs) {
      const r = await call(name, args, timeoutMs);
      assert.equal(r.isError, true, `${name} should have failed but returned: ${r.text.slice(0, 500)}`);
      return r.text;
    },
    calls(role) {
      const file = path.join(state, "calls.jsonl");
      if (!existsSync(file)) return [];
      const out: string[][] = [];
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line) continue;
        const o = parseObject(line);
        const a = o.args;
        if (o.role === role && Array.isArray(a)) out.push(a.map(String));
      }
      return out;
    },
    alivePids,
    async close() {
      if (closed) return;
      closed = true;
      await client.close();
      const deadline = Date.now() + 5000;
      while (alivePids().length && Date.now() < deadline) await sleep(50);
      const left = alivePids();
      for (const p of left) process.kill(p, "SIGKILL");
      await fs.rm(dir, { recursive: true, force: true });
      assert.deepEqual(left, [], "fake processes were left running after the client disconnected");
    },
  };
}
