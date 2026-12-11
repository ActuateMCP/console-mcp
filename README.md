# console-mcp

An MCP server that provides read access to the data shown in macOS Console.app. This covers the unified log of the Mac, booted simulators and paired iPhones and iPads, plus log files, crash and diagnostic reports, and crash reports stored on paired devices.

The server runs `/usr/bin/log`, `xcrun devicectl`, `xcrun simctl`, `atos` and the device log tools as child processes with argument arrays, never through a shell. It reads the `DiagnosticReports` folders directly. The MCP transport is stdio.

## Installation

| Requirement | Used for |
|---|---|
| macOS, Node.js 22 or later | Running the server |
| Xcode | `devicectl` (device list, device crash reports) and `simctl` (simulator list and logs) |
| Xcode or the Command Line Tools | Symbolication with `atos` and `dwarfdump` |
| pymobiledevice3 (`pipx install pymobiledevice3`) or libimobiledevice (`brew install libimobiledevice`) | Live device logs and device log snapshots. pymobiledevice3 is preferred when both are installed. |

Clone the repository and install the dependencies.

```bash
cd console-mcp
npm install
```

`npm install` builds `dist/` through the `prepare` script. Run `npm run build` after changing the source.

## Quickstart

Register `dist/index.js` with the MCP client by absolute path.

```bash
claude mcp add console -- node /absolute/path/to/console-mcp/dist/index.js
```

```bash
codex mcp add console -- node /absolute/path/to/console-mcp/dist/index.js
```

Clients configured through JSON, such as Claude Desktop, take this entry.

```json
{
  "mcpServers": {
    "console": { "command": "node", "args": ["/absolute/path/to/console-mcp/dist/index.js"] }
  }
}
```

Apps started from the Dock don't inherit the shell's `PATH`. If `node` is not found, set `command` to the output of `which node`.

These `log_show` arguments return errors logged by Safari in the last 10 minutes.

```json
{ "process": "Safari", "message_type": ["error"], "last": "10m" }
```

## Usage

### Tools

| Tool | Behavior |
|---|---|
| `log_show` | Returns past log entries in a `last` window (default `5m`) or a `start`/`end` range, filtered as described in [Filters and options](#filters-and-options). Reads a `.logarchive` given in `archive`. Returns the most recent `limit` entries (default 50). |
| `log_stream` | Captures live entries for `seconds` and blocks until done. `device` streams a paired iPhone or iPad. `stop_reason` is `max_entries`, `seconds` or `exited`. |
| `log_stream_start` | Starts a background recording session and returns its `session_id` immediately. Accepts `simulator` and `device`. |
| `log_stream_read` | Returns the entries recorded since the previous read. The session continues recording. |
| `log_stream_stop` | Stops a session, frees its slot and returns its unread entries. Returns the newest `limit` entries (default 500, counted after collapsing) and counts the older unread entries in `discarded_unread`. |
| `log_stream_list` | Lists sessions with `received`, `delivered`, `unread` and `dropped` counts, `level`, `buffer_entries` and `detail`. Includes sessions that ended but were not stopped. |
| `log_wait` | Blocks until one entry, or `count` entries, match, then returns them with the entries logged just before. Requires at least one filter. With `session_id` it also matches unread entries that arrived before the call and leaves them unread. `predicate` is not accepted in that mode and belongs on the session. Without `session_id` it streams the Mac, a `simulator` or a `device` directly. A timeout returns `matched: false`, not an error. |
| `log_summary` | Aggregates a time range instead of returning entries. Returns counts by type, top processes, subsystems and libraries, the most frequent messages with numbers, hex values, UUIDs and IPs templated, top errors, and a histogram of non-empty buckets (`histogram: false` omits it). Takes the same filters as `log_show`, including `archive`. Tracks at most 100,000 distinct messages, and `capped` counts the entries beyond that limit. Totals and the histogram remain exact. |
| `log_collect` | Writes the log to a `.logarchive`. Requires an admin account on the Mac. With `device` it copies the full structured log of a paired iPhone or iPad without root, which often takes minutes. Returns the archive size, the time range covered, the duration and the free disk space. Read the archive with `log_show` `archive`. |
| `list_log_files` | Lists log files under `~/Library/Logs`, `/Library/Logs` and `/var/log`, newest first. `binary: true` marks files `read_log_file` cannot return as text. |
| `read_log_file` | Returns the end of a log file by default, a page from a byte `offset`, or the lines matching `contains`. `contains` is a substring, or a JavaScript regex with `regex: true`, and is case-insensitive unless `case_sensitive: true`. A regex tests the first 64K characters of each line, and matching stops after 10 s with `stopped_early`. Decompresses `.gz` and `.bz2`. An `offset` past the end returns an error with the file size. Binary files and paths outside the log folders, symlinks included, are rejected. |
| `list_crash_reports` | Lists the DiagnosticReports folders, newest first. Each report has a `kind` derived from its file name and, where the name contains one, a `process`. Filters are `kind`, `process` (case-insensitive exact match, `""` disables it) and `name_contains`. `by_kind` counts matches of every kind before the `kind` filter. Reports from simulator processes include `simulator`, the simulator UDID. |
| `read_crash_report` | Returns a report by name, paged with `offset`. `.ips` crash reports are rendered in Console's layout with the exception, crashed thread, backtraces, registers and binary images. `format: "raw"` returns the file unchanged. Jetsam reports are summarized as memory status, killed processes with reasons, and the largest processes. Threads without frames are omitted and listed. An unknown name returns close matches. An `offset` past the end returns an error with the length. |
| `trash_crash_report` | Moves a report to the Trash, where it can be restored. |
| `reveal_in_finder` | Selects a report or log file in Finder. |
| `list_devices` | Lists paired iPhones, iPads and Apple Watches, and simulators. Only booted simulators are listed unless `booted_simulators_only: false`. A device's `state` describes the Xcode tunnel. `disconnected` means the tunnel is idle, and every device tool still works with a paired iPhone or iPad in that state. |
| `list_device_crash_reports` | Lists the crash and diagnostic reports stored on a paired iPhone or iPad, newest first. `kind` is derived from the file name and is one of `crash`, `jetsam`, `resource`, `user_fault`, `hang`, `trace`, `diagnostic`, `analytics` or `metadata`. `kind` also filters, and `by_kind` counts every kind before that filter. Reports from a paired Apple Watch are under `ProxiedDevice-*/`. |
| `read_device_crash_report` | Copies one report from the device and returns it, in Console's layout by default. A `trace` (binary `.tailspin`) is rejected and must be opened in Instruments or `spindump`. |
| `logs_around_crash` | Returns the log from `before_seconds` before a crash to `after_seconds` after it, in `entries`, oldest first. `entries[crash_index]` is the first entry after the crash. The report can be from the Mac, a simulator, or a device with a collected `archive`. `scope` is `process` (the crashed process), `pid` (that instance), `related` (lines naming the process as a word) or `all`. `message_type`, `subsystem`, `message_contains` and `exclude` narrow the result. A `.diag` report covering an interval is read over the whole interval, or around its end when the interval exceeds an hour. Also returns the exception, the top frames of the crashed thread and `symbolication`. A crash inside a simulator, identified by its path or its `CoreSimulator.SimDevice.<UDID>` coalition, is read from that simulator's log (the simulator must be booted) or from an `archive`, never from the Mac's log. |
| `save_search` / `list_saved_searches` / `delete_saved_search` | Manage saved searches, which the log tools load through `saved_search`. `save_search` with `saved_search` stores a refinement of an existing search, copied at save time. |

Entries are returned as compact JSON with the fields `time`, `type`, `process`, `pid`, `subsystem`, `category`, `sender` and `message`. All times are local time with the UTC offset. Unknown arguments are rejected by name, for example `Unrecognized key: "processs"`.

### Filters and options

The log tools accept these arguments.

| Argument | Effect |
|---|---|
| `process`, `pid`, `subsystem`, `category`, `library`, `message_contains`, `thread_id`, `activity_id` | Match the corresponding entry field. `library` is the image that logged the entry. |
| `message_type` | Restricts entry types, for example `["error", "fault"]`. |
| `exclude` | Object with `process`, `subsystem`, `category`, `library` and `message_contains` lists to exclude. |
| `predicate` | Raw NSPredicate, AND-ed with the other filters. Unbalanced parentheses or quotes are rejected. A predicate `log` rejects returns `log`'s error and the syntax basics. |
| `saved_search` | Starts from a saved search. A filter given directly replaces the saved value for that field. Predicates are AND-ed and exclude lists merged. |
| `simulator` | Reads a booted simulator's log instead of the Mac's. Takes a name, a UDID or `"booted"`. With no simulator booted, the error lists the simulators and the boot command. |
| `start`, `end` | `YYYY-MM-DD HH:MM:SS`, `YYYY-MM-DD HH:MM` or `YYYY-MM-DD`, in local time. A `+hhmm` offset may follow the time. |
| `last` | Positive duration such as `30s`, `5m`, `2h` or `1d`. `"boot"` on `log_show` and `log_summary` reads since the last boot. `log_collect` accepts only minutes, hours or days. With `archive`, `last` counts back from the end of the archive. |
| `save_to` | `log_show` only. Writes the returned entries, after collapsing, as JSON lines to a new file at an absolute path. |
| `detail` | Adds a `details` object with the fields of Console's detail pane. These are the thread ID, activity, parent and creator activity IDs, trace ID, format string, full process and sender paths and UUIDs, sender PC, boot UUID, user ID, signpost data and backtrace. 64-bit IDs are strings to keep them exact. Output is about 3 times larger. |
| `signposts` | Includes signpost events, which `log` omits by default. |
| `collapse` | Merges repeated entries with the same type, process, subsystem, category, library and message into one entry with `repeats`, `last_time` and, when pids differ, `pids`. `"consecutive"` (default) merges adjacent runs. `"all"` merges every repeat into its first occurrence, and `log_show` and `log_stream_stop` then keep the most recently repeated groups. `"none"` disables merging. |

`limit` and `log_stream`'s `max_entries` count entries after collapsing. To fill `limit`, `log_show` reads up to 20 times `limit` raw entries, at most 100,000. When that cap cuts off older matches, `collapse_window` notes that repeat counts cover only the entries read.

Entries caused by the server's own child processes (`log`, `xcrun devicectl`, `simctl`, `atos`, `mdfind` and others) are omitted and counted in `hidden_own_entries`. This covers entries those processes log while running, matched by pid and time so a later process reusing the pid is kept, and helper-daemon entries that name one of them by pid. Daemon entries without the pid are kept. CoreDeviceService, remoted and CoreSimulatorService log roughly 15 to 60 such entries per `list_devices` call.

An empty result includes a `hint`. It states that process names match exactly, lists running processes with similar names (Mac only), and indicates whether `message_type`, `level` or the time range excludes entries.

Results containing entries are limited to `CONSOLE_MCP_MAX_RESULT_CHARS`. Beyond the limit the oldest entries are omitted and counted in `trimmed_for_size`. `log_stream_read` omits the newest entries instead and leaves them unread. `logs_around_crash` keeps the entries closest to the crash.

### Recording sessions

A session records in the background while other tools reproduce a problem. Sessions are server-wide, so any client of the server process can read, wait on or stop a session by `session_id`.

A session stops after `max_seconds` (default 600, max 3600). It buffers at most `buffer_entries` unread entries (default 10,000), drops older unread entries and counts them in `dropped`. At most 8 sessions exist at once. A session that ended by itself, by reaching its time limit or because `log` exited, keeps its unread entries and still counts toward the 8 until you call `log_stream_stop` on it. All child processes are stopped when the server exits.

### Symbolication

`read_crash_report`, `read_device_crash_report` and `logs_around_crash` symbolicate `.ips` crash reports whose frames lack symbols. The matching dSYM is located by UUID through Spotlight and any `dsym_paths` given, each a `.dSYM`, a folder or an `.xcarchive`. `atos` resolves function names and file and line. Every readable `.ips` report has a `# symbolication:` line, or a `symbolication` field in `logs_around_crash`. It lists what was resolved, what was not and why (no dSYM found, UUID mismatch with both UUIDs, function names without file and line), or `not needed`. `symbolicate: false` disables symbolication.

### Devices

| Console.app feature | console-mcp |
|---|---|
| Live log stream from a paired iPhone or iPad | `device` on `log_stream`, `log_stream_start` and `log_wait`, over USB or Wi-Fi |
| Live log stream from an Apple Watch | Not supported |
| Device log snapshot | `log_collect` with `device`, then `log_show` with `archive`. Includes every field. |
| Device crash reports | `list_device_crash_reports` and `read_device_crash_report`, including Watch reports synced to the iPhone |
| Simulator logs | `simulator` on the log tools |

A live device stream uses pymobiledevice3 when found, otherwise `idevicesyslog`. The stream's `source` field names the backend.

| | pymobiledevice3 | `idevicesyslog` |
|---|---|---|
| Entry fields | Same as `log_show`, including subsystem, category, library and `detail` | Time, type, process, pid, library and message |
| Time zone | Mac local time with offset | Device local time without offset |
| Filters | All except `activity_id` and `predicate`. `thread_id` requires `detail: true`. | `process`, `pid`, `library`, `message_contains`, `message_type`, `level`, and `exclude` for process, library and message_contains |
| Connection | Xcode's connection for devices listed by `list_devices`, started if idle, without root and without usbmuxd. usbmuxd for other devices. | usbmuxd |

The device must be paired with the Mac and unlocked once since connecting.

pymobiledevice3 is GPL-3.0 and runs as a separate program. console-mcp contains none of its code.

## Configuration

### Environment overrides

| Variable | Default | Effect |
|---|---|---|
| `CONSOLE_MCP_LOG_BIN` | `/usr/bin/log` | Path of the `log` binary. The tests set it. |
| `CONSOLE_MCP_REPORT_DIRS` | `~/Library/Logs/DiagnosticReports`, `/Library/Logs/DiagnosticReports` and the `Retired` subfolder of each | Colon-separated absolute report folders. `~` is expanded. |
| `CONSOLE_MCP_LOG_DIRS` | `~/Library/Logs`, `/Library/Logs`, `/var/log` | Colon-separated absolute log-file folders. `~` is expanded. |
| `CONSOLE_MCP_SAVED_SEARCHES` | `~/Library/Application Support/console-mcp/saved-searches.json` | Path of the saved-searches file. |
| `CONSOLE_MCP_XCRUN` | `/usr/bin/xcrun` | Path of `xcrun`, used for `devicectl`, `simctl` and symbolication. |
| `CONSOLE_MCP_PMD3` | Searches `PATH`, `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin` | Absolute path of `pymobiledevice3`, or `off` to always use `idevicesyslog`. An invalid value is reported on first device use. |
| `CONSOLE_MCP_IDEVICE_DIR` | Searches `/opt/homebrew/bin`, `/usr/local/bin` | Folder containing `idevicesyslog` and `idevice_id`. |
| `CONSOLE_MCP_MAX_MSG_CHARS` | `2000` | Maximum message length in characters. Longer messages are truncated. Positive integer. |
| `CONSOLE_MCP_MAX_RESULT_CHARS` | `40000` | Maximum log result size in characters. Positive integer. |

An invalid numeric or folder value stops the server at startup with an error naming the variable.

### Permissions

- `log show` and `log stream` require an admin account. For a non-admin account, run the server with sudo.
- Messages marked private appear as `<private>`. A logging profile that sets `Enable-Private-Data` unredacts them. Remove the profile afterwards.
- `/Library/Logs/DiagnosticReports` may require Full Disk Access for the app that launches the server.

### Example predicates

```text
messageType == error
subsystem BEGINSWITH "com.apple.bluetooth"
process == "kernel" AND eventMessage CONTAINS "Sandbox"
senderImagePath ENDSWITH "WebKit"
```

## Architecture

| Path | Contents |
|---|---|
| [src/index.ts](src/index.ts) | Entry point. Loads the tool modules, connects the stdio transport and stops child processes on exit. |
| [src/server.ts](src/server.ts) | MCP server. Validates tool arguments with zod and rejects unknown keys. |
| [src/tools/](src/tools) | Tool modules for logs, wait, summary, files, reports, devices, crash context and saved searches. |
| [src/core/](src/core) | `log` command construction and parsing, filters and predicates, sessions, collapsing, `.ips` parsing, symbolication, the devicectl, idevicesyslog and pymobiledevice3 backends, and result size limits. |

## Development and testing

```bash
npm run build
npm test
```

`npm test` compiles the sources and tests with `tsconfig.test.json` and runs them with `node --test`. The suite contains three groups.

- Unit tests for the ndjson, idevicesyslog, pymobiledevice3 and `.ips` parsers, predicates, collapsing and message templates.
- End-to-end tests that drive the server over MCP against fake `log`, `xcrun`, `pymobiledevice3` and `idevicesyslog` programs in [test/fakes](test/fakes). They require no device.
- Live tests against the Mac's `log`, on macOS only. `CONSOLE_MCP_SKIP_LIVE=1` skips them.

`npm run test:live` runs only the live tests. Setting `CONSOLE_MCP_TEST_DEVICE` to a device name or UDID adds tests against a paired iPhone or iPad.

## Limitations

- macOS only.
- No live log stream from an Apple Watch. Console.app reads it through the iPhone using private Apple interfaces.
- Live device streams do not accept NSPredicates. Collect a snapshot with `log_collect` and query it with `log_show`.
- A device snapshot can contain the whole log store regardless of `last` and `start`, which is hundreds of MB and several minutes over Wi-Fi with `idevicesyslog`. Delete archives after use.
- The pymobiledevice3 route through Xcode's connection depends on a private Apple service. A macOS update can break it until pymobiledevice3 is updated.
- macOS retains Info entries for minutes and Debug entries not at all outside live streams, so `level: "info"` or `"debug"` on a past range returns few entries. Use `log_stream_start` to capture them.
- `log stream` and `log show` convert the same timestamp slightly differently, so a live entry's `time` can be a few ms later than the `log_show` time of the same entry.
- System frameworks in device crash reports are not symbolicated, because no iOS DeviceSupport lookup is done. Inlined frames are not expanded.

## License

MIT. See [LICENSE](LICENSE).
