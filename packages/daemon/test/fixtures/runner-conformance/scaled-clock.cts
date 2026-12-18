// Loaded only by the conformance-check tests that ask for it: node --require into the check, and through NODE_OPTIONS
// (passed on with the check's --pass-env) into the runner double and the fake agent it starts. With OPENRIG_TEST_CLOCK_SCALE
// (a factor above 1) and OPENRIG_TEST_CLOCK_EPOCH (a shared start, in ms) both set, the three processes read one clock that
// runs that many times faster: Date counts scaled time from the shared start, and every timer's delay shrinks by the same
// factor. Each window the check waits, each beat the double sends and each time the check compares then keeps its value
// in scaled time, so a bound is exactly as strict as in a real run. Only real I/O latency counts for more in scaled terms.
// File times read through statSync are mapped onto the same clock, so a check that compares a file's mtime with a time it
// logged still compares like with like. Without both variables, nothing changes.
const factor = Number(process.env.OPENRIG_TEST_CLOCK_SCALE);
const epoch = Number(process.env.OPENRIG_TEST_CLOCK_EPOCH);
if (factor > 1 && Number.isFinite(epoch)) {
  const RealDate = Date;
  const scaledNow = () => Math.floor(epoch + (RealDate.now() - epoch) * factor);
  globalThis.Date = class extends RealDate {
    constructor(...args: [] | [number]) { if (args.length === 0) super(scaledNow()); else super(...args); }
    static now() { return scaledNow(); }
  } as DateConstructor;
  const fs = require("node:fs") as { statSync: typeof import("node:fs").statSync };
  const realStatSync = fs.statSync;
  fs.statSync = (function (...args: Parameters<typeof realStatSync>) {
    const stats = realStatSync(...args);
    if (stats && typeof stats.mtimeMs === "number") {
      const numericStats = stats as import("node:fs").Stats;
      for (const key of ["atimeMs", "mtimeMs", "ctimeMs", "birthtimeMs"] as const) numericStats[key] = epoch + (numericStats[key] - epoch) * factor;
    }
    return stats;
  }) as typeof realStatSync;
  const shrink = (ms?: number) => (typeof ms === "number" && ms > 0 ? ms / factor : ms);
  const { setTimeout: realSetTimeout, setInterval: realSetInterval } = globalThis;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
    realSetTimeout(fn, shrink(ms), ...rest)) as typeof setTimeout;
  globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
    realSetInterval(fn, shrink(ms), ...rest)) as typeof setInterval;
}
