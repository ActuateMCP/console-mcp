/** Every child process the server starts, so none outlive it (and so their own log entries can be recognized). */
import type { ChildProcess } from "node:child_process";
import path from "node:path";

const live = new Set<ChildProcess>();

/** A process this server started: pid, executable name and argv (argv[0] first). */
export interface OwnChild {
  pid: number;
  name: string;
  /** Names it may log under: the executable, plus the tool `xcrun` execs (devicectl, simctl, atos...). */
  names: string[];
  args: string[];
  /** Epoch ms when it was started, and when it exited (if it has). */
  start: number;
  end?: number;
}

/** The most recent children, running or exited, newest last. Bounded so a long-lived server doesn't grow. */
const MAX_REMEMBERED = 512;
const started = new Map<number, OwnChild>();

/** Remember a child (from spawn or execFile) until it closes. */
export function track<C extends ChildProcess>(child: C): C {
  live.add(child);
  child.once("close", () => live.delete(child));
  if (child.pid !== undefined) {
    const name = path.basename(child.spawnfile);
    const args = [...child.spawnargs];
    const names = [name];
    // xcrun execs the tool in the same process, which then logs under the tool's name.
    if (name === "xcrun" && args[1] !== undefined && !args[1].startsWith("-")) names.push(path.basename(args[1]));
    const own: OwnChild = { pid: child.pid, name, names, args, start: Date.now() };
    child.once("exit", () => (own.end = Date.now()));
    started.delete(child.pid);
    started.set(child.pid, own);
    if (started.size > MAX_REMEMBERED) {
      const oldest = started.keys().next();
      if (!oldest.done) started.delete(oldest.value);
    }
  }
  return child;
}

/**
 * Slack around a child's lifetime when matching log times: `track` runs just after the process
 * started, and helper daemons log about a child's exit a moment after it.
 */
const BEFORE_MS = 1000;
const AFTER_MS = 2000;

/**
 * The child with this pid that this server started (recently), if it was alive at `timeMs`
 * (so a later process that reused the pid isn't mistaken for ours).
 */
export function ownChild(pid: number, timeMs: number): OwnChild | undefined {
  const c = started.get(pid);
  if (!c || timeMs < c.start - BEFORE_MS) return undefined;
  if (c.end !== undefined && timeMs > c.end + AFTER_MS) return undefined;
  return c;
}

export function ownChildren(): Iterable<OwnChild> {
  return started.values();
}

/** Kill every child still running (called on server exit). */
export function killAllChildren() {
  for (const c of live) c.kill("SIGKILL");
}
