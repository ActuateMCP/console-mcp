/** Times as `log` and the reports show them. */

const pad = (v: number, n = 2) => String(v).padStart(n, "0");

/**
 * Local time with the UTC offset, like `log`'s timestamps: "2026-12-09 21:18:11-0600" (whole seconds),
 * or with `ms`, "2026-12-09 21:18:11.123-0600".
 */
export function localStamp(t: Date | number, opts: { ms?: boolean } = {}): string {
  const d = typeof t === "number" ? new Date(t) : t;
  const off = -d.getTimezoneOffset();
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    (opts.ms ? `.${pad(d.getMilliseconds(), 3)}` : "") +
    `${off < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`
  );
}
