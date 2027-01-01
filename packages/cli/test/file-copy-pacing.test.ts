// Native SSH copy pacing and safe retry: a person can limit a large SSH copy (one rate on the host entry, overridden per
// copy, unset is unlimited), and retry an interruption without a partial file replacing a good destination.
import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCopyRate, formatCopyRate } from "../src/lib/copy-rate.js";
import { planFileCopy, buildRsyncArgv, runFileCopy, pacedKib, partialFolders, type CopyPlan } from "../src/lib/file-transfer.js";
import { validateHostRegistry, type SshHostEntry } from "../src/host-registry.js";
import { fileCommand } from "../src/commands/file.js";

const PACED: SshHostEntry = { id: "slow-box", transport: "ssh", target: "slow.example", copy_rate_limit: "64KiB/s" };
const PLAIN: SshHostEntry = { id: "fast-box", transport: "ssh", target: "fast.example" };
const registryLoader = () => ({ ok: true as const, registry: { hosts: [PACED, PLAIN] } });
const plan = (src: string, dst: string, rateLimit?: string, dryRun = false) => {
  const planned = planFileCopy(src, dst, { registryLoader, rateLimit, dryRun });
  if (!planned.ok) throw new Error(planned.error);
  return planned.plan;
};

describe("the rate grammar", () => {
  it("takes a whole number with its unit, and unlimited only where allowed", () => {
    expect(parseCopyRate("64KiB/s")).toEqual({ ok: true, limit: { kibPerSecond: 64 } });
    expect(parseCopyRate("2MiB/s")).toEqual({ ok: true, limit: { kibPerSecond: 2048 } });
    expect(parseCopyRate("unlimited", { allowUnlimited: true })).toEqual({ ok: true, limit: "unlimited" });
    for (const bad of ["64", "64K", "64KB/s", "64kib/s", "0KiB/s", "1.5MiB/s", "-1KiB/s", "unlimited", ""]) {
      expect(parseCopyRate(bad).ok, bad).toBe(false);
    }
    expect(formatCopyRate({ kibPerSecond: 2048 })).toBe("2MiB/s");
    expect(formatCopyRate({ kibPerSecond: 64 })).toBe("64KiB/s");
  });

  it("a host entry's rate is checked when the registry loads; a bad one names the field and the form", () => {
    const bad = validateHostRegistry({ hosts: [{ id: "x", transport: "ssh", target: "x", copy_rate_limit: "64" }] }, "/fixture/hosts.yaml");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("copy_rate_limit");
    const good = validateHostRegistry({ hosts: [{ id: "x", transport: "ssh", target: "x", copy_rate_limit: "64KiB/s" }] }, "/fixture/hosts.yaml");
    expect(good.ok && good.registry.hosts[0]).toMatchObject({ copy_rate_limit: "64KiB/s" });
    expect(validateHostRegistry({ hosts: [{ id: "h", transport: "http", url: "http://h", copy_rate_limit: "64KiB/s" }] }, "/f").ok).toBe(false);
  });
});

describe("the effective rate: the copy's flag, else the remote host's entry, else unlimited", () => {
  it("an upload takes the destination host's rate; a download the source host's", () => {
    expect(plan("/tmp/a", "slow-box:/srv/a").rate).toEqual({ limit: { kibPerSecond: 64 }, origin: "host", hostId: "slow-box" });
    expect(plan("slow-box:/srv/a", "/tmp/a").rate).toEqual({ limit: { kibPerSecond: 64 }, origin: "host", hostId: "slow-box" });
    expect(plan("/tmp/a", "fast-box:/srv/a").rate).toEqual({ limit: "unlimited", origin: "unset" });
  });

  it("the flag wins, including an explicit unlimited", () => {
    expect(plan("/tmp/a", "slow-box:/srv/a", "1MiB/s").rate).toEqual({ limit: { kibPerSecond: 1024 }, origin: "flag" });
    expect(plan("/tmp/a", "slow-box:/srv/a", "unlimited").rate).toEqual({ limit: "unlimited", origin: "flag" });
    expect(plan("/tmp/a", "fast-box:/srv/a", "32KiB/s").rate).toEqual({ limit: { kibPerSecond: 32 }, origin: "flag" });
  });

  it("a malformed flag is refused before anything runs", () => {
    const bad = planFileCopy("/tmp/a", "slow-box:/srv/a", { registryLoader, rateLimit: "64" });
    expect(bad).toMatchObject({ ok: false, code: "bad_rate" });
  });

  it("a rate on a local copy isn't refused: the copy runs unpaced, as before, and says the rate wasn't applied", () => {
    const local = planFileCopy("/tmp/a", "/tmp/b", { registryLoader, rateLimit: "64KiB/s" });
    if (!local.ok) throw new Error(local.error);
    expect(local.plan.rateNotApplied).toMatch(/a rate limit applies to copies over ssh; this local copy runs unpaced/);
    expect(pacedKib(local.plan)).toBeNull();
    expect(buildRsyncArgv(local.plan)).toEqual(buildRsyncArgv(plan("/tmp/a", "/tmp/b")));
    expect(partialFolders(local.plan)).toBeNull();
    // An explicit unlimited asks for nothing a local copy can't do.
    const unlimited = plan("/tmp/a", "/tmp/b", "unlimited");
    expect(unlimited.rateNotApplied).toBeUndefined();
  });

  it("a rate on a native Windows SFTP copy isn't refused: it runs unpaced and says so, with the choices", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const planned = planFileCopy("C:\\data\\a.bin", "slow-box:/srv/a", { registryLoader });
      if (!planned.ok) throw new Error(planned.error);
      expect(planned.plan.rate).toMatchObject({ origin: "host", hostId: "slow-box" });
      expect(planned.plan.rateNotApplied).toMatch(/native Windows copies over SFTP can't be paced yet, so this copy runs unpaced/);
      expect(planned.plan.rateNotApplied).toMatch(/--rate-limit unlimited/);
      expect(planned.plan.rateNotApplied).toMatch(/copy_rate_limit on host 'slow-box'/);
      expect(pacedKib(planned.plan)).toBeNull();
      expect(partialFolders(planned.plan)).toBeNull();
      expect(planned.plan.expected).toBeUndefined();
    } finally { Object.defineProperty(process, "platform", platform); }
  });
});

describe("the rsync argv", () => {
  it("a paced copy passes --bwlimit in KiB (no suffix), keeps an interrupted file aside in .rig-partial, and keeps the link checked", () => {
    const argv = buildRsyncArgv(plan("/tmp/a", "slow-box:/srv/a"));
    const sep = argv.indexOf("--");
    const options = argv.slice(0, sep);
    expect(options).toContain("--bwlimit=64");
    expect(options).toContain("--partial-dir=.rig-partial");
    expect(options).not.toContain("--partial");
    expect(options).not.toContain("--append");
    expect(options).not.toContain("--inplace");
    expect(options).toContain("--progress");
    // The keepalive is added to whatever else the ssh command carries (its connect timeout, host-key options, user).
    const e = argv[argv.indexOf("-e") + 1]!;
    expect(e.startsWith("ssh -o ConnectTimeout=10")).toBe(true);
    expect(e.endsWith(" -o ServerAliveInterval=15 -o ServerAliveCountMax=4")).toBe(true);
    const planned = planFileCopy("/tmp/a", "slow-box:/srv/a", { registryLoader: () => ({ ok: true as const, registry: { hosts: [{ ...PACED, user: "openrig" }] } }) });
    if (!planned.ok) throw new Error(planned.error);
    const withUser = buildRsyncArgv(planned.plan);
    expect(withUser[withUser.indexOf("-e") + 1]).toBe("ssh -o ConnectTimeout=10 -l openrig -o ServerAliveInterval=15 -o ServerAliveCountMax=4");
    expect(sep).toBe(argv.length - 3);
  });

  it("an unpaced copy (unset, or an explicit unlimited) has the same argv as before", () => {
    const before = ["--archive", "--itemize-changes", "--stats", "-e", "ssh -o ConnectTimeout=10", "--", "/tmp/a", "fast.example:/srv/a"];
    expect(buildRsyncArgv(plan("/tmp/a", "fast-box:/srv/a"))).toEqual(before);
    expect(buildRsyncArgv(plan("/tmp/a", "fast-box:/srv/a", "unlimited"))).toEqual(before);
    expect(buildRsyncArgv(plan("/tmp/a", "slow-box:/srv/a", "unlimited"))).toEqual(before.map(a => a === "fast.example:/srv/a" ? "slow.example:/srv/a" : a));
  });

  it("a paced dry run moves nothing and passes the rate, and no progress", () => {
    const argv = buildRsyncArgv(plan("/tmp/a", "slow-box:/srv/a", undefined, true));
    expect(argv).toContain("--dry-run");
    expect(argv).toContain("--bwlimit=64");
    expect(argv).not.toContain("--progress");
  });
});

describe("expected duration", () => {
  it("a local source's size over the rate, before the transfer; an unknown size reads unknown", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pacing-"));
    writeFileSync(path.join(dir, "a.bin"), Buffer.alloc(128 * 1024));
    mkdirSync(path.join(dir, "sub")); writeFileSync(path.join(dir, "sub", "b.bin"), Buffer.alloc(64 * 1024));
    expect(plan(path.join(dir, "a.bin"), "slow-box:/srv/a").expected).toEqual({ bytes: 128 * 1024, seconds: 2 });
    expect(plan(dir, "slow-box:/srv/d").expected).toEqual({ bytes: 192 * 1024, seconds: 3 });
    expect(plan("slow-box:/srv/a", path.join(dir, "out")).expected).toEqual({ bytes: null, seconds: null });
    // An unpaced copy doesn't walk its source: no size, no duration, as before this change.
    expect(plan(path.join(dir, "a.bin"), "fast-box:/srv/a").expected).toBeUndefined();
    expect(plan(dir, "slow-box:/srv/d", "unlimited").expected).toBeUndefined();
    expect(plan(dir, path.join(dir, "copy"), "64KiB/s").expected).toBeUndefined();
  });
});

type FakeChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: (signal?: string) => boolean; killed: string[] };
function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.killed = [];
  child.kill = (signal = "SIGTERM") => { child.killed.push(signal); setImmediate(() => child.emit("close", null, signal)); return true; };
  return child;
}

describe("a paced copy that stops", () => {
  it("cancellation stops the rsync child (its ssh goes with it) and says where interrupted data was kept", async () => {
    const child = fakeChild();
    const signals = new EventEmitter();
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "pace-src-")), "a.bin");
    writeFileSync(file, "data");
    const running = runFileCopy(plan(file, "slow-box:/srv/a"), { spawn: (() => child) as never, signals });
    await new Promise(r => setImmediate(r));
    signals.emit("SIGTERM");
    const result = await running;
    expect(child.killed).toEqual(["SIGTERM"]);
    expect(result).toMatchObject({ ok: false, failedStep: "cancelled" });
    // A remote destination without a trailing slash may be a folder: both places are named, and neither as certain.
    expect(result.partialFolder).toBeUndefined();
    expect(result.hint).toContain("If any of an interrupted file arrived, it's kept in slow-box:/srv/.rig-partial (or slow-box:/srv/a/.rig-partial, if the destination is a folder)");
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  it("a second stop signal ends an rsync that hasn't ended on the first", async () => {
    const child = fakeChild();
    child.kill = (signal = "SIGTERM") => { child.killed.push(signal); if (signal === "SIGKILL") setImmediate(() => child.emit("close", null, signal)); return true; };
    const signals = new EventEmitter();
    const running = runFileCopy(plan("/tmp/a", "slow-box:/srv/a"), { spawn: (() => child) as never, signals });
    await new Promise(r => setImmediate(r));
    signals.emit("SIGINT");
    await new Promise(r => setImmediate(r));
    expect(child.killed).toEqual(["SIGTERM"]);
    signals.emit("SIGINT");
    const result = await running;
    expect(child.killed).toEqual(["SIGTERM", "SIGKILL"]);
    expect(result).toMatchObject({ ok: false, failedStep: "cancelled" });
    // A killed rsync may not have kept what it had: said so, and no folder is given as holding it.
    expect(result.partialFolder).toBeUndefined();
    expect(result.hint).toContain("rsync was killed, so data from an interrupted file may not have been kept");
    expect(signals.listenerCount("SIGINT")).toBe(0);
  });

  it("a failed paced upload names where its partial data is kept, and how to finish it", async () => {
    const child = fakeChild();
    // A single local file: its partial has one known folder.
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "pace-src-")), "a.bin");
    writeFileSync(file, "data");
    const running = runFileCopy(plan(file, "slow-box:/srv/dir/"), { spawn: (() => child) as never, signals: new EventEmitter() });
    child.stderr.emit("data", "rsync: connection unexpectedly closed\n");
    child.emit("close", 12);
    const result = await running;
    expect(result).toMatchObject({ ok: false, failedStep: "ssh-unreachable", partialFolder: "slow-box:/srv/dir/.rig-partial" });
    // Whether any data arrived isn't known: it's said as "if any", not as kept.
    expect(result.hint).toContain("If any of an interrupted file arrived, it's kept in slow-box:/srv/dir/.rig-partial");
    expect(result.hint).toContain("run the same copy again");
  });

  it("ssh's keepalive giving up on a dead link reads as an unreachable host", async () => {
    const child = fakeChild();
    const running = runFileCopy(plan("/tmp/a", "slow-box:/srv/a"), { spawn: (() => child) as never, signals: new EventEmitter() });
    child.stderr.emit("data", "Timeout, server 127.0.0.1 not responding.\r\nrsync: [sender] write error: Broken pipe (32)\nrsync error: error in socket IO (code 10)\n");
    child.emit("close", 10);
    expect(await running).toMatchObject({ ok: false, failedStep: "ssh-unreachable", hint: expect.stringContaining("slow-box:/srv/.rig-partial (or slow-box:/srv/a/.rig-partial") });
  });

  it("progress lines reach the caller as they arrive", async () => {
    const child = fakeChild();
    const seen: string[] = [];
    const running = runFileCopy(plan("/tmp/a", "slow-box:/srv/a"), { spawn: (() => child) as never, signals: new EventEmitter(), onProgress: line => seen.push(line) });
    child.stdout.emit("data", "a\n     32,768  25%   64.00kB/s    0:00:01\r     65,536  50%   64.00kB/s    0:00:01\r");
    child.emit("close", 0);
    expect((await running).ok).toBe(true);
    expect(seen).toEqual(["32,768  25%   64.00kB/s    0:00:01", "65,536  50%   64.00kB/s    0:00:01"]);
  });
});

describe("rig file copy output", () => {
  async function runCommand(args: string[], result = { ok: true, failedStep: "none" as const, exitCode: 0, stdout: "", stderr: "", bytesTransferred: 10 }) {
    const out: string[] = [], err: string[] = [];
    const log = console.log, error = console.error;
    console.log = (...a: unknown[]) => out.push(a.join(" ")); console.error = (...a: unknown[]) => err.push(a.join(" "));
    let ran: CopyPlan | undefined;
    try {
      await fileCommand({ registryLoader, run: async (p: CopyPlan) => { ran = p; return result; } }).parseAsync(["node", "file", "copy", ...args]);
    } finally { console.log = log; console.error = error; process.exitCode = undefined; }
    return { out: out.join("\n"), err: err.join("\n"), ran };
  }

  it("JSON says the rate and where it came from, and the expected duration", async () => {
    const { out } = await runCommand(["/etc/hostname", "slow-box:/srv/a", "--json", "--dry-run"]);
    const json = JSON.parse(out);
    expect(json.rate).toEqual({ limit: "64KiB/s", kibPerSecond: 64, origin: "host", hostId: "slow-box", applied: true, notApplied: null });
    expect(json.expected).toMatchObject({ bytes: expect.any(Number) });
    const unset = JSON.parse((await runCommand(["/etc/hostname", "fast-box:/srv/a", "--json"])).out);
    expect(unset.rate).toEqual({ limit: "unlimited", kibPerSecond: null, origin: "unset", applied: true, notApplied: null });
    expect(unset.expected).toEqual({ bytes: null, seconds: null });
    const flag = JSON.parse((await runCommand(["/etc/hostname", "slow-box:/srv/a", "--json", "--rate-limit", "unlimited"])).out);
    expect(flag.rate).toEqual({ limit: "unlimited", kibPerSecond: null, origin: "flag", applied: true, notApplied: null });
    const local = JSON.parse((await runCommand(["/etc/hostname", "/tmp/rig-copy-out", "--json", "--rate-limit", "64KiB/s"])).out);
    expect(local.ok).toBe(true);
    expect(local.rate).toMatchObject({ limit: "64KiB/s", origin: "flag", applied: false, notApplied: expect.stringContaining("this local copy runs unpaced") });
    expect(local.expected).toEqual({ bytes: null, seconds: null });
  });

  it("a local copy given a rate says before it starts that the rate isn't applied, then copies", async () => {
    const local = await runCommand(["/etc/hostname", "/tmp/rig-copy-out", "--rate-limit", "64KiB/s"]);
    expect(local.err).toMatch(/^Rate not applied: a rate limit applies to copies over ssh; this local copy runs unpaced/m);
    expect(local.err).not.toContain("Copying at");
    expect(local.ran && pacedKib(local.ran)).toBeNull();
    expect(local.out).toContain("Copied /etc/hostname");
  });

  it("human output names the rate and its origin, before a paced transfer with its expected duration", async () => {
    const dry = await runCommand(["/etc/hostname", "slow-box:/srv/a", "--dry-run"]);
    expect(dry.out).toContain("rate: 64KiB/s (from host slow-box)");
    const paced = await runCommand(["/etc/hostname", "slow-box:/srv/a"]);
    expect(paced.err).toMatch(/Copying at 64KiB\/s \(from host slow-box\): up to \d+ bytes, up to about \d+ s at that rate \(less for data the destination already has\), plus connection setup; a stalled link takes longer\./);
    const unset = await runCommand(["/etc/hostname", "fast-box:/srv/a", "--dry-run"]);
    expect(unset.out).toContain("rate: unlimited (not set)");
  });
});

describe("#5725 review: where interrupted data is, and what a copy says", () => {
  it("a local destination that's a folder receives into it; one that isn't, beside it", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pace-dst-"));
    mkdirSync(path.join(dir, "out"));
    const planned = planFileCopy("slow-box:/srv/a", path.join(dir, "out"), { registryLoader, rateLimit: "64KiB/s" });
    if (!planned.ok) throw new Error(planned.error);
    expect(partialFolders(planned.plan)).toEqual([path.join(dir, "out", ".rig-partial")]);
    const file = planFileCopy("slow-box:/srv/a", path.join(dir, "new.bin"), { registryLoader, rateLimit: "64KiB/s" });
    if (!file.ok) throw new Error(file.error);
    expect(partialFolders(file.plan)).toEqual([path.join(dir, ".rig-partial")]);
  });

  it("a remote destination without a trailing slash names both candidate folders", () => {
    expect(partialFolders(plan("/tmp/a", "slow-box:/srv/out"))).toEqual(["slow-box:/srv/.rig-partial", "slow-box:/srv/out/.rig-partial"]);
    expect(partialFolders(plan("/tmp/a", "slow-box:/srv/out/"))).toEqual(["slow-box:/srv/out/.rig-partial"]);
  });

  it("a rate that's a mapping is refused with the usual message, not a thrown error, by both validators' shared text", () => {
    const bad = validateHostRegistry({ hosts: [{ id: "x", transport: "ssh", target: "x", copy_rate_limit: { toString: 64 } }] } as never);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("copy_rate_limit: A mapping isn't a rate OpenRig reads");
    const list = validateHostRegistry({ hosts: [{ id: "x", transport: "ssh", target: "x", copy_rate_limit: ["64KiB/s"] }] } as never);
    if (!list.ok) expect(list.error).toContain("copy_rate_limit: A list isn't a rate OpenRig reads");
  });
});

describe("#5725 review round 2: a folder copy's partials", () => {
  it("a folder copy names no single folder: each interrupted file's partial is in its own destination folder's .rig-partial", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pace-dir-"));
    mkdirSync(path.join(dir, "sub"));
    writeFileSync(path.join(dir, "sub", "data.bin"), "data");
    const child = fakeChild();
    const running = runFileCopy(plan(dir, "slow-box:/srv/dir/"), { spawn: (() => child) as never, signals: new EventEmitter() });
    child.stderr.emit("data", "rsync: connection unexpectedly closed\n");
    child.emit("close", 12);
    const result = await running;
    expect(result.partialFolder).toBeUndefined();
    // Copied without a trailing slash, the folder arrives under its own name: a top-level file's partial is there.
    expect(result.hint).toContain(`If any of an interrupted file arrived, it's kept in a .rig-partial folder in that file's own destination folder (for a file at the top, slow-box:/srv/dir/${path.basename(dir)}/.rig-partial)`);
  });

  it("a folder copied with a trailing slash arrives as its contents: a top-level file's partial is in the destination's own", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pace-dir-"));
    writeFileSync(path.join(dir, "data.bin"), "data");
    const child = fakeChild();
    const running = runFileCopy(plan(`${dir}/`, "slow-box:/srv/dir/"), { spawn: (() => child) as never, signals: new EventEmitter() });
    child.stderr.emit("data", "rsync: connection unexpectedly closed\n");
    child.emit("close", 12);
    expect((await running).hint).toContain("(for a file at the top, slow-box:/srv/dir/.rig-partial)");
  });

  it("a remote source without a trailing slash may be a file or a folder: the hint names no top-level folder it can't know", async () => {
    const out = mkdtempSync(path.join(os.tmpdir(), "pace-out-"));
    const child = fakeChild();
    const running = runFileCopy(plan("slow-box:/srv/data", `${out}/`), { spawn: (() => child) as never, signals: new EventEmitter() });
    child.stderr.emit("data", "rsync: connection unexpectedly closed\n");
    child.emit("close", 12);
    const hint = (await running).hint ?? "";
    expect(hint).toContain("a .rig-partial folder in that file's own destination folder");
    expect(hint).not.toContain("for a file at the top");
  });

  // rsync makes a destination that isn't there yet into a folder for a folder source, and receives into it: without a
  // trailing slash on the source the folder nests under its name there, with one its contents arrive directly.
  it.each([[false], [true]] as const)("a local folder copied to a destination without a trailing slash (source slash %s): rsync receives into it as a folder", async (slash) => {
    const src = mkdtempSync(path.join(os.tmpdir(), "pace-src-"));
    writeFileSync(path.join(src, "top.txt"), "data");
    const child = fakeChild();
    const running = runFileCopy(plan(slash ? `${src}/` : src, "slow-box:/srv/newdest"), { spawn: (() => child) as never, signals: new EventEmitter() });
    child.stderr.emit("data", "rsync: connection unexpectedly closed\n");
    child.emit("close", 12);
    const expected = slash ? "slow-box:/srv/newdest/.rig-partial" : `slow-box:/srv/newdest/${path.basename(src)}/.rig-partial`;
    expect((await running).hint).toContain(`(for a file at the top, ${expected})`);
  });

  it("a download into a link to a folder keeps its partial inside the linked folder", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "pace-link-"));
    mkdirSync(path.join(base, "real"));
    symlinkSync(path.join(base, "real"), path.join(base, "linkdir"));
    expect(partialFolders(plan("slow-box:/srv/report.bin", path.join(base, "linkdir")))).toEqual([path.join(base, "linkdir", ".rig-partial")]);
  });

  it("a paced copy says which source folders named .rig-partial rsync left out, never silently", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pace-named-"));
    mkdirSync(path.join(dir, ".rig-partial"));
    writeFileSync(path.join(dir, ".rig-partial", "report.txt"), "mine");
    writeFileSync(path.join(dir, "data.bin"), "data");
    const child = fakeChild();
    const running = runFileCopy(plan(`${dir}/`, "slow-box:/srv/dir/"), { spawn: (() => child) as never, signals: new EventEmitter() });
    child.emit("close", 0);
    const result = await running;
    expect(result.warnings).toEqual([expect.stringContaining("so these weren't copied: .rig-partial")]);
  });
});
