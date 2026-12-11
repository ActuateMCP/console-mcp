#!/usr/bin/env node
/**
 * console-mcp — gives agents read access to what macOS Console.app shows:
 * the unified log (via /usr/bin/log), log files, and crash / diagnostic reports.
 *
 * Transport: stdio (works with Claude Code, Claude Desktop, any MCP client).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { server } from "./server.js";
import { stopAllSessions } from "./core/sessions.js";
import { killAllChildren } from "./core/children.js";
// Each tools module registers its tools when imported; order sets the tool list order.
import "./tools/logs.js";
import "./tools/wait.js";
import "./tools/summary.js";
import "./tools/files.js";
import "./tools/reports.js";
import "./tools/devices.js";
import "./tools/crashcontext.js";
import "./tools/saved.js";

// Stop every background `log stream` / idevicesyslog when the client goes away or the server is stopped.
process.on("exit", () => {
  stopAllSessions();
  killAllChildren();
});
process.stdin.on("close", () => process.exit(0));
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => process.exit(0));

await server.connect(new StdioServerTransport());
