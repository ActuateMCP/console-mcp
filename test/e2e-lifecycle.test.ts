/**
 * Server lifecycle over MCP: the tool list, the session cap, and that no child process
 * (`log stream`, idevicesyslog, simctl spawn) outlives the client.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEVICE_UDID } from "./helpers/constants.js";
import { objs, str } from "./helpers/json.js";
import { startHarness } from "./helpers/server.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const TOOLS = [
  "log_show",
  "log_stream",
  "log_stream_start",
  "log_stream_read",
  "log_stream_stop",
  "log_stream_list",
  "log_collect",
  "log_wait",
  "log_summary",
  "list_log_files",
  "read_log_file",
  "list_crash_reports",
  "read_crash_report",
  "trash_crash_report",
  "reveal_in_finder",
  "list_devices",
  "list_device_crash_reports",
  "read_device_crash_report",
  "logs_around_crash",
  "save_search",
  "list_saved_searches",
  "delete_saved_search",
];

describe("server lifecycle", () => {
  it("lists every tool, each with a description and an object input schema", async () => {
    const h = await startHarness();
    try {
      const { tools } = await h.client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        TOOLS,
      );
      for (const t of tools) {
        assert.ok((t.description ?? "").length > 20, `${t.name} has no real description`);
        assert.equal(t.inputSchema.type, "object");
      }
    } finally {
      await h.close();
    }
  });

  it("caps sessions at 8, counting ended ones until they are stopped", async () => {
    const h = await startHarness();
    try {
      const ids: string[] = [];
      for (let i = 0; i < 7; i++) ids.push(str(await h.json("log_stream_start", { process: "Ready" }), "session_id"));
      // An ended session still holds a slot.
      ids.push(str(await h.json("log_stream_start", { process: "Exits" }), "session_id"));
      await sleep(200);
      const e = await h.error("log_stream_start", { process: "Ready" });
      assert.match(e, /Too many sessions \(8, 7 running\)\. Stop one with log_stream_stop: /);
      for (const id of ids) assert.ok(e.includes(id));
      await h.json("log_stream_stop", { session_id: ids[7] });
      const ninth = await h.json("log_stream_start", { process: "Ready" });
      assert.equal(ninth.running, true);
      const list = await h.json("log_stream_list");
      assert.equal(objs(list, "sessions").length, 8);
    } finally {
      await h.close();
    }
  });

  it("stops every session and in-flight wait when the client disconnects", async () => {
    const h = await startHarness();
    try {
      await h.json("log_stream_start", { process: "Ready" });
      await h.json("log_stream_start", { process: "Silent" }); // a stream that never writes
      await h.json("log_stream_start", { device: DEVICE_UDID });
      await h.json("log_stream_start", { simulator: "booted", process: "Ready" });
      // A wait that is still running when the client goes away.
      void h.call("log_wait", { process: "Silent", timeout_seconds: 120 }, 130_000);
      await sleep(700);
      assert.ok(h.alivePids().length >= 5, `expected 5 running fakes, got ${h.alivePids().length}`);
    } finally {
      // close() fails if any fake is still running 5 s after the client disconnected.
      await h.close();
    }
  });

  it(
    "stops a blocking log_stream that is in flight when the client disconnects",
    async () => {
      const h = await startHarness();
      try {
        void h.call("log_stream", { process: "Silent", seconds: 120 }, 130_000);
        await sleep(700);
        assert.equal(h.alivePids().length, 1);
      } finally {
        await h.close();
      }
    },
  );
});
