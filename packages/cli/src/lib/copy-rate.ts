// A native SSH copy's rate limit, as a person writes it: a whole number with its unit, `64KiB/s` or `2MiB/s`. The unit is
// always written, so a value never depends on which rsync reads it: rsync takes a bare number as KiB (1024 bytes) per
// second, and that is the number OpenRig passes. A per-copy override may also say `unlimited`.
// The daemon's registry reader checks the same grammar (packages/daemon/src/domain/hosts/hosts-registry-reader.ts).

export type CopyRateLimit = { kibPerSecond: number } | "unlimited";

const RATE = /^([1-9][0-9]{0,8})(KiB|MiB)\/s$/;

/** Parses a rate. `unlimited` only where allowed (a per-copy override; a host entry without the field is unlimited). */
export function parseCopyRate(text: string, opts: { allowUnlimited?: boolean } = {}): { ok: true; limit: CopyRateLimit } | { ok: false; error: string } {
  const value = text.trim();
  if (opts.allowUnlimited && value === "unlimited") return { ok: true, limit: "unlimited" };
  const match = RATE.exec(value);
  if (!match) {
    return { ok: false, error: `'${text}' isn't a rate OpenRig reads: write a whole number and its unit, such as 64KiB/s or 2MiB/s${opts.allowUnlimited ? ", or unlimited" : ""}. KiB is 1024 bytes.` };
  }
  const kibPerSecond = Number(match[1]) * (match[2] === "MiB" ? 1024 : 1);
  return { ok: true, limit: { kibPerSecond } };
}

export function formatCopyRate(limit: CopyRateLimit): string {
  if (limit === "unlimited") return "unlimited";
  return limit.kibPerSecond % 1024 === 0 ? `${limit.kibPerSecond / 1024}MiB/s` : `${limit.kibPerSecond}KiB/s`;
}
