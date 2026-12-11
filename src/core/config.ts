/** Paths and limits shared by all tools. */
import os from "node:os";
import path from "node:path";

/** A positive whole number from the environment, or `fallback` when unset or empty. */
function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`${name} must be a positive whole number, not "${raw}"`);
  return Number(raw);
}

/**
 * Colon-separated folders from the environment. A leading `~` is expanded (MCP client configs don't run a shell);
 * anything else must be absolute, since a relative folder would depend on the server's working directory.
 */
function folders(name: string, fallback: string[]): string[] {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return raw
    .split(":")
    .filter(Boolean)
    .map((d) => {
      const p = d === "~" ? os.homedir() : d.startsWith("~/") ? path.join(os.homedir(), d.slice(2)) : d;
      if (!path.isAbsolute(p)) throw new Error(`${name} must list absolute folders, not "${d}"`);
      return p;
    });
}

export const LOG_BIN = process.env.CONSOLE_MCP_LOG_BIN ?? "/usr/bin/log";
export const MAX_MSG_CHARS = positiveInt("CONSOLE_MCP_MAX_MSG_CHARS", 2000);
/** Largest log result in characters of JSON; MCP clients refuse results much past this. */
export const MAX_RESULT_CHARS = positiveInt("CONSOLE_MCP_MAX_RESULT_CHARS", 40_000);

export const REPORT_DIRS = folders("CONSOLE_MCP_REPORT_DIRS", [
  path.join(os.homedir(), "Library/Logs/DiagnosticReports"),
  path.join(os.homedir(), "Library/Logs/DiagnosticReports/Retired"),
  "/Library/Logs/DiagnosticReports",
  "/Library/Logs/DiagnosticReports/Retired",
]);

// Console.app's "Log Reports", "~/Library/Logs", "/Library/Logs" and "/var/log" sections.
export const LOG_DIRS = folders("CONSOLE_MCP_LOG_DIRS", [path.join(os.homedir(), "Library/Logs"), "/Library/Logs", "/var/log"]);
