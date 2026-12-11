/** Regression tests for the ndjson reader behind log_show / log_stream / recording sessions. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type LogCommand, runLogEntries } from "../src/core/run.js";

/** A child that writes `parts` to stdout as separate writes, a little apart, then exits. */
function writer(parts: Buffer[]): LogCommand {
  const hex = JSON.stringify(parts.map((p) => p.toString("hex")));
  const script =
    `const parts = ${hex}.map((h) => Buffer.from(h, "hex"));` +
    `let i = 0; const next = () => { if (i >= parts.length) return; process.stdout.write(parts[i++], () => setTimeout(next, 30)); }; next();`;
  return { bin: process.execPath, args: ["-e", script], source: "test", verb: "show", format: "ndjson" };
}

describe("ndjson reader", () => {
  it("keeps multi-byte UTF-8 characters that are split across chunks", async () => {
    const message = "café ✓ 日本 🎉";
    const line = Buffer.from(JSON.stringify({ timestamp: "2026-01-15 10:00:00.000000-0500", eventMessage: message }) + "\n");
    // Split inside the 4-byte emoji and inside the 3-byte check mark.
    const emoji = line.indexOf(Buffer.from("🎉")) + 2;
    const check = line.indexOf(Buffer.from("✓")) + 1;
    const parts = [line.subarray(0, check), line.subarray(check, emoji), line.subarray(emoji)];
    const r = await runLogEntries(writer(parts), { timeoutMs: 10_000, detail: false });
    assert.equal(r.total, 1);
    assert.equal(r.entries[0].message, message);
  });
});

describe("empty filter values on device streams", () => {
  it("deviceFilter treats an empty message_type list as no type filter", async () => {
    const { deviceFilter } = await import("../src/core/run.js");
    const f = deviceFilter({ message_type: [] }, "default");
    assert.equal(f({ time: "2026-01-15 10:00:00.000000", type: "Error", process: "ExampleApp", pid: 1, message: "x" }), true);
  });
});
