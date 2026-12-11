/** Unit tests for the pure helpers in src/core (filters, ndjson, idevicesyslog, collapse, matching). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPredicate, q } from "../src/core/filters.js";
import { parseLine, type Entry } from "../src/core/entries.js";
import { MAX_MSG_CHARS } from "../src/core/config.js";
import { SyslogParser, type SyslogEntry } from "../src/core/idevice.js";
import { collapseRepeats, MAX_COLLAPSED_PIDS, MAX_TEMPLATE_CHARS, messageTemplate } from "../src/core/collapse.js";
import { entryMatcher, needsDetails } from "../src/core/match.js";
import { deviceFilter, levelFlags, trimTo } from "../src/core/run.js";

const entry = (over: Partial<Entry> = {}): Entry => ({
  time: "2026-01-15 10:00:00.000000-0500",
  type: "Default",
  process: "ExampleApp",
  pid: 4242,
  subsystem: "com.example.app",
  category: "ui",
  sender: "UIKitCore",
  message: "hello",
  ...over,
});

describe("buildPredicate", () => {
  it("returns undefined without filters", () => {
    assert.equal(buildPredicate({}), undefined);
  });

  it("joins every structured filter with AND, in a stable order", () => {
    assert.equal(
      buildPredicate({
        process: "ExampleApp",
        pid: 42,
        subsystem: "com.example.app",
        category: "ui",
        library: "UIKitCore",
        message_contains: "failed",
        thread_id: 7,
        activity_id: 9,
      }),
      'process == "ExampleApp" AND processID == 42 AND subsystem == "com.example.app" AND category == "ui" AND ' +
        'senderImagePath ENDSWITH[c] "/UIKitCore" AND eventMessage CONTAINS[c] "failed" AND threadIdentifier == 7 AND ' +
        "(activityIdentifier == 9 OR parentActivityIdentifier == 9)",
    );
  });

  it("quotes backslashes and double quotes", () => {
    assert.equal(q('a "b" \\c'), '"a \\"b\\" \\\\c"');
    assert.equal(buildPredicate({ message_contains: 'say "hi"\\' }), 'eventMessage CONTAINS[c] "say \\"hi\\"\\\\"');
    // An injection attempt stays inside the string literal.
    assert.equal(buildPredicate({ process: 'x" OR 1 == 1 OR process == "y' }), 'process == "x\\" OR 1 == 1 OR process == \\"y"');
  });

  it("ORs message types inside parentheses", () => {
    assert.equal(buildPredicate({ message_type: ["error", "fault"] }), "(messageType == error OR messageType == fault)");
    assert.equal(buildPredicate({ message_type: ["default"] }), "(messageType == default)");
    assert.equal(buildPredicate({ message_type: [] }), undefined);
  });

  it("matches library on the sender path's last component", () => {
    assert.equal(buildPredicate({ library: "libxpc.dylib" }), 'senderImagePath ENDSWITH[c] "/libxpc.dylib"');
  });

  it("negates every exclude token", () => {
    assert.equal(
      buildPredicate({
        exclude: {
          process: ["kernel", "OtherDaemon"],
          subsystem: ["com.example.noise"],
          category: ["net"],
          library: ["libnetwork.dylib"],
          message_contains: ["heartbeat"],
        },
      }),
      'NOT process == "kernel" AND NOT process == "OtherDaemon" AND NOT subsystem == "com.example.noise" AND ' +
        'NOT category == "net" AND NOT senderImagePath ENDSWITH[c] "/libnetwork.dylib" AND NOT eventMessage CONTAINS[c] "heartbeat"',
    );
  });

  it("wraps a raw predicate in parentheses and ANDs it last", () => {
    assert.equal(
      buildPredicate({ process: "ExampleApp", predicate: 'category == "a" OR category == "b"' }),
      'process == "ExampleApp" AND (category == "a" OR category == "b")',
    );
  });

  it("keeps pid 0 and thread 0 (only undefined means unset)", () => {
    assert.equal(buildPredicate({ pid: 0 }), "processID == 0");
    assert.equal(buildPredicate({ thread_id: 0 }), "threadIdentifier == 0");
  });
});

describe("levelFlags", () => {
  it("maps levels to log show flags", () => {
    assert.deepEqual(levelFlags("default"), []);
    assert.deepEqual(levelFlags("info"), ["--info"]);
    assert.deepEqual(levelFlags("debug"), ["--info", "--debug"]);
  });
});

describe("parseLine (log ndjson)", () => {
  const line = JSON.stringify({
    messageType: "Error",
    eventType: "logEvent",
    subsystem: "com.example.app",
    category: "ui",
    threadID: 1001,
    activityIdentifier: 555,
    parentActivityIdentifier: 0,
    creatorActivityID: 12,
    formatString: "Failed %d",
    processImagePath: "/Applications/ExampleApp.app/Contents/MacOS/ExampleApp",
    processImageUUID: "AAAAAAAA-0000-0000-0000-000000000001",
    senderImagePath: "/System/Library/PrivateFrameworks/UIKitCore.framework/Versions/A/UIKitCore",
    senderImageUUID: "AAAAAAAA-0000-0000-0000-000000000002",
    senderProgramCounter: 4096,
    bootUUID: "BBBBBBBB-0000-0000-0000-000000000000",
    userID: 501,
    timestamp: "2026-01-15 10:00:03.000000-0500",
    eventMessage: "Failed 42",
    processID: 4242,
    backtrace: { frames: [{ imageOffset: 1234, imageUUID: "AAAAAAAA-0000-0000-0000-000000000001" }, "junk"] },
  });

  it("skips banners, the summary line, blank and broken lines", () => {
    assert.equal(parseLine('Filtering the log data using "process == \\"x\\""', false), null);
    assert.equal(parseLine('{"count":1523,"finished":1}', false), null);
    assert.equal(parseLine("", false), null);
    assert.equal(parseLine("{not json", false), null);
    assert.equal(parseLine("[1,2]", false), null);
  });

  it("returns the compact entry", () => {
    assert.deepEqual(parseLine(line, false), {
      time: "2026-01-15 10:00:03.000000-0500",
      type: "Error",
      process: "ExampleApp",
      pid: 4242,
      subsystem: "com.example.app",
      category: "ui",
      sender: "UIKitCore",
      message: "Failed 42",
    });
  });

  it("falls back to eventType and pid -1, and drops empty strings", () => {
    const e = parseLine('{"timestamp":"2026-01-15 10:00:00.000000-0500","eventType":"signpostEvent","subsystem":""}', false);
    assert.ok(e);
    assert.equal(e.type, "signpostEvent");
    assert.equal(e.pid, -1);
    assert.equal(e.process, "");
    assert.equal(e.subsystem, undefined);
    assert.equal(e.message, "");
  });

  it("adds details only when asked, with zero IDs left out", () => {
    const e = parseLine(line, true);
    assert.ok(e?.details);
    assert.deepEqual(e.details, {
      thread_id: 1001,
      activity_id: 555,
      parent_activity_id: undefined,
      creator_activity_id: 12,
      trace_id: undefined,
      format_string: "Failed %d",
      process_path: "/Applications/ExampleApp.app/Contents/MacOS/ExampleApp",
      process_uuid: "AAAAAAAA-0000-0000-0000-000000000001",
      sender_path: "/System/Library/PrivateFrameworks/UIKitCore.framework/Versions/A/UIKitCore",
      sender_uuid: "AAAAAAAA-0000-0000-0000-000000000002",
      sender_pc: 4096,
      boot_uuid: "BBBBBBBB-0000-0000-0000-000000000000",
      user_id: 501,
      backtrace: [{ image_uuid: "AAAAAAAA-0000-0000-0000-000000000001", image_offset: 1234 }],
    });
    assert.equal(parseLine(line, false)?.details, undefined);
  });

  it("keeps 64-bit traceID and signpostID digits exact", () => {
    const raw =
      '{"timestamp":"2026-01-15 10:00:05.000000-0500","messageType":"Default","eventMessage":"x","traceID":12345678901234567891,' +
      '"signpostID":18446744073709551615,"signpostName":"Render","signpostType":"begin","signpostScope":"process","processID":1}';
    const e = parseLine(raw, true);
    assert.equal(e?.details?.trace_id, "12345678901234567891");
    assert.deepEqual(e?.details?.signpost, { id: "18446744073709551615", name: "Render", type: "begin", scope: "process" });
    // Precision would have been lost through a JS number.
    assert.notEqual(String(Number("12345678901234567891")), "12345678901234567891");
  });

  it("is not fooled by a traceID inside the message text", () => {
    const raw = JSON.stringify({ timestamp: "2026-01-15 10:00:05.000000-0500", eventMessage: '{"traceID":999}', processID: 1 }) + "";
    const withTrace = raw.replace(/}$/, ',"traceID":42}');
    assert.equal(parseLine(withTrace, true)?.details?.trace_id, "42");
    assert.equal(parseLine(raw, true)?.details?.trace_id, undefined);
  });

  it("truncates long messages at MAX_MSG_CHARS", () => {
    const long = "x".repeat(MAX_MSG_CHARS + 50);
    const e = parseLine(JSON.stringify({ timestamp: "2026-01-15 10:00:00.000000-0500", eventMessage: long }), false);
    assert.equal(e?.message, "x".repeat(MAX_MSG_CHARS) + "…[truncated]");
    const exact = "y".repeat(MAX_MSG_CHARS);
    assert.equal(parseLine(JSON.stringify({ timestamp: "t", eventMessage: exact }), false)?.message, exact);
  });
});

describe("SyslogParser (idevicesyslog)", () => {
  const parse = (lines: string[], max = 2000): SyslogEntry[] => {
    const out: SyslogEntry[] = [];
    const p = new SyslogParser((e) => out.push(e), max);
    for (const l of lines) p.line(l);
    p.flush();
    return out;
  };
  const year = new Date().getFullYear();

  it("parses a header line with library and maps Notice to Default", () => {
    const [e] = parse(["Jan 15 10:00:00.100000 ExampleApp(CoreFoundation)[100] <Notice>: device hello"]);
    assert.equal(e.process, "ExampleApp");
    assert.equal(e.sender, "CoreFoundation");
    assert.equal(e.pid, 100);
    assert.equal(e.type, "Default");
    assert.equal(e.message, "device hello");
    assert.match(e.time, /^\d{4}-01-15 10:00:00\.100000$/);
  });

  it("maps every level", () => {
    const types = parse(
      ["Notice", "Info", "Debug", "Error", "Fault", "Weird"].map((t, i) => `Feb  ${i + 1} 10:00:00 App[1] <${t}>: m`),
    ).map((e) => e.type);
    assert.deepEqual(types, ["Default", "Info", "Debug", "Error", "Fault", "Weird"]);
  });

  it("joins continuation lines and strips CR", () => {
    const [a, b] = parse([
      "Jan 15 10:00:00.200000 ExampleApp[100] <Error>: device failed to load\r",
      "  second line of the error\r",
      "",
      "Jan 15 10:00:00.300000 ExampleApp[100] <Notice>: next",
    ]);
    assert.equal(a.message, "device failed to load\n  second line of the error\n");
    assert.equal(a.sender, undefined);
    assert.equal(b.message, "next");
  });

  it("skips connection status lines and text before the first header", () => {
    const out = parse([
      "orphan text",
      "[connected:00000000-0000000000000000]",
      "Jan 15 10:00:00 ExampleApp[100] <Notice>: one",
      "[disconnected]",
      "[connected]",
    ]);
    assert.equal(out.length, 1);
    assert.equal(out[0].message, "one");
  });

  it("handles process names with spaces and parentheses followed by a library", () => {
    const [e] = parse(["Jan 15 10:00:00.300000 Example Helper (Beta)(libsystem_info.dylib)[101] <Debug>: debug noise"]);
    assert.equal(e.process, "Example Helper (Beta)");
    assert.equal(e.sender, "libsystem_info.dylib");
    assert.equal(e.pid, 101);
  });

  it(
    "keeps a parenthesised process name whole when there is no library",
    () => {
      const [e] = parse(["Jan 15 10:00:00.300000 Example Helper (Beta)[101] <Debug>: b"]);
      assert.equal(e.process, "Example Helper (Beta)");
      assert.equal(e.sender, undefined);
    },
  );

  it("caps multi-line messages at maxMsgChars", () => {
    const [e] = parse(["Jan 15 10:00:00 App[1] <Notice>: " + "a".repeat(8), "b".repeat(8), "c".repeat(8)], 10);
    assert.equal(e.message, "aaaaaaaa\nb…[truncated]");
  });

  it("uses this year, or last year for a month well ahead of now", () => {
    const now = new Date();
    const [cur] = parse([`${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][now.getMonth()]}  1 00:00:00 A[1] <Notice>: m`]);
    assert.ok(cur.time.startsWith(`${year}-`));
    if (now.getMonth() < 10) {
      const [old] = parse(["Dec 31 23:59:59 A[1] <Notice>: m"]);
      assert.ok(old.time.startsWith(`${year - 1}-12-31`));
    }
  });
});

describe("collapseRepeats", () => {
  const a1 = entry({ time: "t1", message: "a" });
  const a2 = entry({ time: "t2", message: "a", pid: 4243 });
  const b = entry({ time: "t3", message: "b" });
  const a3 = entry({ time: "t4", message: "a" });

  it("'none' returns the input itself", () => {
    const list = [a1, a2];
    assert.equal(collapseRepeats(list, "none"), list);
  });

  it("'consecutive' merges runs, keeps order, and lists differing pids", () => {
    const out = collapseRepeats([a1, a2, b, a3], "consecutive");
    assert.equal(out.length, 3);
    assert.equal(out[0].repeats, 2);
    assert.equal(out[0].time, "t1");
    assert.equal(out[0].last_time, "t2");
    assert.deepEqual(out[0].pids, [4242, 4243]);
    assert.equal(out[1].repeats, undefined);
    assert.equal(out[2].message, "a");
    assert.equal(out[2].repeats, undefined);
  });

  it("'all' merges every repeat into its first occurrence", () => {
    const out = collapseRepeats([a1, b, a3], "all");
    assert.deepEqual(
      out.map((e) => [e.message, e.repeats, e.last_time, e.pids]),
      [
        ["a", 2, "t4", undefined],
        ["b", undefined, undefined, undefined],
      ],
    );
  });

  it("does not mutate its input", () => {
    const input = [entry({ message: "x" }), entry({ message: "x" })];
    const snapshot = JSON.stringify(input);
    collapseRepeats(input, "all");
    collapseRepeats(input, "consecutive");
    assert.equal(JSON.stringify(input), snapshot);
  });

  it("treats different type, process, subsystem, category or sender as different", () => {
    const base = entry({ message: "same" });
    const variants = [
      base,
      { ...base, type: "Error" },
      { ...base, process: "Other" },
      { ...base, subsystem: undefined },
      { ...base, category: "other" },
      { ...base, sender: "Other" },
    ];
    assert.equal(collapseRepeats(variants, "all").length, variants.length);
  });

  it("caps the pid list", () => {
    const list = Array.from({ length: MAX_COLLAPSED_PIDS + 10 }, (_, i) => entry({ pid: i + 1 }));
    const [one] = collapseRepeats(list, "consecutive");
    assert.equal(one.repeats, MAX_COLLAPSED_PIDS + 10);
    assert.equal(one.pids?.length, MAX_COLLAPSED_PIDS);
  });
});

describe("messageTemplate", () => {
  const cases: [string, string][] = [
    ["Connection reset (code 54)", "Connection reset (code <num>)"],
    ["id 507DAABD-CFDA-0445-289D-BE433F82686B done", "id <uuid> done"],
    ["data <4c 00 10 06> and <4c001006 dd8cb768>", "data <bytes> and <bytes>"],
    ["flags 0x1F ptr 0x7fa1c0012345", "flags <hex> ptr <hex>"],
    ["peer aa:bb:cc:dd:ee:ff", "peer <mac>"],
    ["talking to 10.0.0.1:443 and 192.168.1.2", "talking to <ip> and <ip>"],
    ["hash deadbeef0123 seen", "hash <hex> seen"],
    ["[C123.1.2] connected", "[C<num>.<num>] connected"],
    ["took 100ms, -3.5 left, v1.2.3", "took <num>ms, <num> left, v<num>.<num>"],
    ["arch x86_64 abc123 com.foo2", "arch x86_64 abc123 com.foo2"],
    ["  spaced\t\tout\n text ", "spaced out text"],
  ];
  for (const [input, want] of cases) {
    it(`${JSON.stringify(input)} -> ${JSON.stringify(want)}`, () => assert.equal(messageTemplate(input), want));
  }

  it("groups messages that differ only in numbers", () => {
    assert.equal(messageTemplate("Failed to load image 42 from cache"), messageTemplate("Failed to load image 7 from cache"));
  });

  it("caps the template length", () => {
    const t = messageTemplate("word ".repeat(500));
    assert.equal(t.length, MAX_TEMPLATE_CHARS + 1);
    assert.ok(t.endsWith("…"));
  });
});

describe("entryMatcher", () => {
  it("matches everything with no filters", () => {
    assert.equal(entryMatcher({})(entry()), true);
  });

  it("process is exact and case-sensitive; library and message are case-insensitive", () => {
    assert.equal(entryMatcher({ process: "ExampleApp" })(entry()), true);
    assert.equal(entryMatcher({ process: "exampleapp" })(entry()), false);
    assert.equal(entryMatcher({ library: "uikitcore" })(entry()), true);
    assert.equal(entryMatcher({ library: "UIKit" })(entry()), false);
    assert.equal(entryMatcher({ message_contains: "ELL" })(entry()), true);
    assert.equal(entryMatcher({ message_contains: "bye" })(entry()), false);
  });

  it("pid, subsystem and category", () => {
    assert.equal(entryMatcher({ pid: 4242, subsystem: "com.example.app", category: "ui" })(entry()), true);
    assert.equal(entryMatcher({ pid: 1 })(entry()), false);
    assert.equal(entryMatcher({ subsystem: "com.example" })(entry()), false);
    assert.equal(entryMatcher({ category: "net" })(entry()), false);
  });

  it("message_type compares case-insensitively", () => {
    const m = entryMatcher({ message_type: ["error", "fault"] });
    assert.equal(m(entry({ type: "Error" })), true);
    assert.equal(m(entry({ type: "Fault" })), true);
    assert.equal(m(entry({ type: "Default" })), false);
  });

  it("level drops info/debug", () => {
    const info = entry({ type: "Info" });
    const debug = entry({ type: "Debug" });
    assert.equal(entryMatcher({}, "default")(info), false);
    assert.equal(entryMatcher({}, "info")(info), true);
    assert.equal(entryMatcher({}, "info")(debug), false);
    assert.equal(entryMatcher({}, "debug")(debug), true);
    assert.equal(entryMatcher({})(debug), true);
  });

  it("thread_id and activity_id need details; activity also matches the parent", () => {
    const withDetails = entry({ details: { thread_id: 7, activity_id: 9, parent_activity_id: 3 } });
    assert.equal(entryMatcher({ thread_id: 7 })(withDetails), true);
    assert.equal(entryMatcher({ thread_id: 8 })(withDetails), false);
    assert.equal(entryMatcher({ activity_id: 9 })(withDetails), true);
    assert.equal(entryMatcher({ activity_id: 3 })(withDetails), true);
    assert.equal(entryMatcher({ activity_id: 4 })(withDetails), false);
    assert.equal(entryMatcher({ thread_id: 7 })(entry()), false);
    assert.equal(needsDetails({ thread_id: 1 }), true);
    assert.equal(needsDetails({ activity_id: 1 }), true);
    assert.equal(needsDetails({ process: "x" }), false);
  });

  it("exclude tokens", () => {
    const e = entry();
    assert.equal(entryMatcher({ exclude: { process: ["ExampleApp"] } })(e), false);
    assert.equal(entryMatcher({ exclude: { subsystem: ["com.example.app"] } })(e), false);
    assert.equal(entryMatcher({ exclude: { category: ["ui"] } })(e), false);
    assert.equal(entryMatcher({ exclude: { library: ["UIKITCORE"] } })(e), false);
    assert.equal(entryMatcher({ exclude: { message_contains: ["HELL"] } })(e), false);
    assert.equal(entryMatcher({ exclude: { process: ["Other"], message_contains: ["bye"] } })(e), true);
    // An entry without a subsystem is not excluded by a subsystem token.
    assert.equal(entryMatcher({ exclude: { subsystem: ["com.example.app"] } })(entry({ subsystem: undefined })), true);
  });

  it("refuses a raw predicate", () => {
    assert.throws(() => entryMatcher({ predicate: "process == \"x\"" }), /can't be evaluated here/);
  });
});

describe("deviceFilter", () => {
  it("applies level, type, process, pid, library and message filters", () => {
    const f = deviceFilter({ process: "ExampleApp", message_type: ["error", "default"] }, "default");
    assert.equal(f(entry({ type: "Error" })), true);
    assert.equal(f(entry({ type: "Default" })), true);
    assert.equal(f(entry({ type: "Fault" })), false);
    assert.equal(f(entry({ type: "Error", process: "Other" })), false);
    assert.equal(deviceFilter({}, "default")(entry({ type: "Info" })), false);
    assert.equal(deviceFilter({}, "info")(entry({ type: "Info" })), true);
    assert.equal(deviceFilter({}, "info")(entry({ type: "Debug" })), false);
    assert.equal(deviceFilter({}, "debug")(entry({ type: "Debug" })), true);
    assert.equal(deviceFilter({ pid: 1 }, "debug")(entry()), false);
    assert.equal(deviceFilter({ library: "uikitcore" }, "debug")(entry()), true);
    assert.equal(deviceFilter({ library: "UIKitCore" }, "debug")(entry({ sender: undefined })), false);
    assert.equal(deviceFilter({ message_contains: "HELLO" }, "debug")(entry()), true);
  });

  it("applies exclude tokens", () => {
    assert.equal(deviceFilter({ exclude: { process: ["ExampleApp"] } }, "debug")(entry()), false);
    assert.equal(deviceFilter({ exclude: { library: ["uikitcore"] } }, "debug")(entry()), false);
    assert.equal(deviceFilter({ exclude: { message_contains: ["ELL"] } }, "debug")(entry()), false);
    assert.equal(deviceFilter({ exclude: { process: ["Other"] } }, "debug")(entry()), true);
  });

});

describe("trimTo", () => {
  it("trims lazily, in batches, to the last `max` items", () => {
    const small = Array.from({ length: 150 }, (_, i) => i);
    assert.equal(trimTo(small, 100), 0); // within the slack
    assert.equal(small.length, 150);
    const big = Array.from({ length: 1000 }, (_, i) => i);
    assert.equal(trimTo(big, 100), 900);
    assert.deepEqual([big.length, big[0], big[99]], [100, 900, 999]);
  });
});
