/** Connected devices and simulators (Console.app's Devices sidebar). */
import { formatShape, pageReport } from "./reports.js";
import { fail, ok } from "../core/respond.js";
import { DEVICE_REPORT_KINDS, type DeviceReportKind, listDeviceCrashLogs, listDevices, readDeviceCrashLog } from "../core/devicectl.js";
import { server } from "../server.js";
import { z } from "zod";

// ---------- devices & simulators (Console.app's Devices sidebar) ----------

const DEVICE_EMPTY = "device must not be empty: give a name or UDID from list_devices";

server.registerTool(
  "list_devices",
  {
    title: "List devices and simulators",
    description:
      "List paired iPhones, iPads and Apple Watches (via Xcode's devicectl) and available simulators with their state. " +
      "A device's `state` is Xcode's tunnel to it: 'disconnected' only means idle, and a paired iPhone/iPad still works with every device tool. " +
      "Use a simulator's name/UDID as `simulator` in the log tools, and a device's name/UDID as `device`.",
    inputSchema: {
      include_simulators: z.boolean().default(true),
      booted_simulators_only: z.boolean().default(true),
    },
  },
  async (a) => {
    try {
      const d = await listDevices();
      const sims = a.include_simulators
        ? d.simulators.filter((s) => !a.booted_simulators_only || s.state === "Booted")
        : [];
      return ok({
        devices: d.physical,
        ...(a.include_simulators ? { simulators: sims, simulators_total: d.simulators.length } : {}),
        ...(d.errors.length ? { errors: d.errors } : {}),
      });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "list_device_crash_reports",
  {
    title: "List a device's crash reports",
    description:
      "List crash and diagnostic reports stored on a paired iPhone/iPad, newest first, each with a `kind` guessed from its file name. " +
      "Reports from a paired Apple Watch are synced to the iPhone and appear under ProxiedDevice-*/ paths. " +
        "`by_kind` counts the matches of every kind, before the `kind` filter.",
    inputSchema: {
      device: z.string().min(1, DEVICE_EMPTY).describe("Device name or UDID from list_devices"),
      path_contains: z.string().optional().describe("Case-insensitive filter, e.g. an app name"),
      kind: z.enum(DEVICE_REPORT_KINDS).optional().describe("Only this kind, e.g. 'crash'"),
      limit: z.number().int().min(1).max(1000).default(50),
    },
  },
  async (a) => {
    try {
      let files = await listDeviceCrashLogs(a.device);
      if (a.path_contains) {
        const n = a.path_contains.toLowerCase();
        files = files.filter((f) => f.path.toLowerCase().includes(n));
      }
      const byKind: Partial<Record<DeviceReportKind, number>> = {};
      for (const f of files) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
      if (a.kind) files = files.filter((f) => f.kind === a.kind);
      return ok({
        device: a.device,
        by_kind: byKind,
        total: files.length,
        returned: Math.min(files.length, a.limit),
        reports: files.slice(0, a.limit),
      });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "read_device_crash_report",
  {
    title: "Read a device crash report",
    description: "Copy one report off the device (path from list_device_crash_reports) and read it, in Console's readable layout by default.",
    inputSchema: { device: z.string().min(1, DEVICE_EMPTY), path: z.string().min(1, "path must not be empty: give a path from list_device_crash_reports"), ...formatShape },
  },
  async (a) => {
    try {
      const body = await readDeviceCrashLog(a.device, a.path);
      return await pageReport(`${a.device}: ${a.path}`, body, a.format, a.offset, a.max_chars, a);
    } catch (e) {
      return fail(e);
    }
  },
);
