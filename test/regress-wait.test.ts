/**
 * Regression tests for log_wait, entryMatcher, messageTemplate and log_summary
 * (bugs found in the wait/match/collapse/summary bug-fix pass). All data is synthetic.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { buildPredicate, type Filters } from "../src/core/filters.js";
import type { Entry } from "../src/core/entries.js";
import { messageTemplate } from "../src/core/collapse.js";
import { entryMatcher } from "../src/core/match.js";
import { messages, num, objs, str } from "./helpers/json.js";
import { type Harness, startHarness } from "./helpers/server.js";

const entry = (over: Partial<Entry> = {}): Entry => ({
  time: "2026-01-15 10:00:00.000000-0500",
  type: "Error",
  process: "ExampleApp",
  pid: 4242,
  subsystem: "com.example.app",
  category: "ui",
  sender: "UIKitCore",
  message: "hello",
  ...over,
});

describe("entryMatcher agrees with buildPredicate on empty filter values", () => {
  const empties: Filters[] = [
    { message_type: [] },
    { process: "" },
    { subsystem: "" },
    { category: "" },
    { library: "" },
    { message_contains: "" },
  ];
  for (const f of empties) {
    it(`${JSON.stringify(f)} is no filter`, () => {
      assert.equal(buildPredicate(f), undefined);
      assert.equal(entryMatcher(f)(entry()), true);
    });
  }

  it("a non-empty message_type list still filters", () => {
    assert.equal(entryMatcher({ message_type: ["fault"] })(entry()), false);
    assert.equal(entryMatcher({ message_type: ["error"] })(entry()), true);
  });
});

describe("messageTemplate on long messages", () => {
  // Synthetic UUID-like ids: deterministic, all hex.
  const id = (seed: number, i: number) => {
    const h = (n: number, w: number) => ((n * 2654435761 + i * 40503 + seed * 2246822519 * n) >>> 0).toString(16).toUpperCase().padStart(8, "0").repeat(2).slice(0, w);
    return `${h(1, 8)}-${h(2, 4)}-${h(3, 4)}-${h(4, 4)}-${h(5, 12)}`;
  };
  const msg = (seed: number) => "ids: " + Array.from({ length: 30 }, (_, i) => id(seed, i)).join(" ");

  it("groups messages that differ only in UUIDs even when the cut falls inside one", () => {
    assert.ok(msg(1).length > 800);
    const a = messageTemplate(msg(1));
    const b = messageTemplate(msg(2));
    assert.equal(a, b);
    assert.ok(a.endsWith("…"), "a cut template says it was cut");
    assert.ok(!/[0-9A-F]{4}/.test(a), `no raw hex left: ${a}`);
  });
});

describe("log_wait / log_summary regressions", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });

  it("session mode: message_type [] means any type, not none", async () => {
    const id = str(await h.json("log_stream_start", {}), "session_id");
    try {
      const r = await h.json("log_wait", { session_id: id, message_type: [], message_contains: "tick 2", timeout_seconds: 5 });
      assert.equal(r.matched, true);
      assert.deepEqual(messages(r, "matches"), ["tick 2"]);
    } finally {
      await h.json("log_stream_stop", { session_id: id });
    }
  });

  it("stream mode: an empty scope filter doesn't turn the stream into an unfiltered firehose", async () => {
    const r = await h.json("log_wait", { process: "", message_contains: "tick 3", timeout_seconds: 10 });
    assert.equal(r.matched, true);
    assert.equal(r.predicate, 'eventMessage CONTAINS[c] "tick 3"');
    assert.deepEqual(messages(r, "matches"), ["tick 3"]);
  });

  it("log_summary histogram stays within 30 buckets and counts every entry for sparse, multi-year, mixed-offset times", async () => {
    const archive = path.join(h.dir, "sparse.logarchive");
    await fs.mkdir(archive);
    const lines: string[] = [];
    const n = 3000;
    for (let i = 0; i < n; i++) {
      // Spread over ~3 years, with two different UTC offsets.
      const t = new Date(Date.UTC(2023, 0, 1) + i * 31_536_007 + (i % 7) * 1000);
      const off = i % 2 ? "-0500" : "+0530";
      const shift = (i % 2 ? -5 * 60 : 5 * 60 + 30) * 60_000;
      const l = new Date(t.getTime() + shift);
      const p = (v: number, w = 2) => String(v).padStart(w, "0");
      const stamp = `${l.getUTCFullYear()}-${p(l.getUTCMonth() + 1)}-${p(l.getUTCDate())} ${p(l.getUTCHours())}:${p(l.getUTCMinutes())}:${p(l.getUTCSeconds())}.000000${off}`;
      lines.push(
        JSON.stringify({
          timestamp: stamp,
          messageType: i % 10 === 0 ? "Error" : "Default",
          eventType: "logEvent",
          processImagePath: "/usr/libexec/exampled",
          processID: 100 + (i % 3),
          eventMessage: `request ${i} done`,
        }),
      );
    }
    await fs.writeFile(path.join(archive, "entries.ndjson"), lines.join("\n") + "\n");
    const s = await h.json("log_summary", { archive });
    assert.equal(num(s, "total"), n);
    const hist = objs(s, "histogram");
    assert.ok(hist.length > 0 && hist.length <= 30, `${hist.length} buckets`);
    assert.equal(hist.reduce((a, b) => a + num(b, "count"), 0), n);
    assert.equal(hist.reduce((a, b) => a + num(b, "errors"), 0), n / 10);
    assert.equal(objs(s, "top_messages")[0].template, "request <num> done");
  });
});
