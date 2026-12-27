// Native SSH copy pacing and safe retry: a person can limit a large SSH copy (one rate on the host entry, overridden per
// copy, unset is unlimited), and retry an interruption without a partial file replacing a good destination.
import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCopyRate, formatCopyRate } from "../src/lib/copy-rate.js";
import { planFileCopy, buildRsyncArgv, runFileCopy, type CopyPlan } from "../src/lib/file-transfer.js";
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

  it("a malformed flag, or a rate on a copy that can't be paced, is refused before anything runs", () => {
    const bad = planFileCopy("/tmp/a", "slow-box:/srv/a", { registryLoader, rateLimit: "64" });
    expect(bad).toMatchObject({ ok: false, code: "bad_rate" });
    const local = planFileCopy("/tmp/a", "/tmp/b", { registryLoader, rateLimit: "64KiB/s" });
    expect(local).toMatchObject({ ok: false, code: "rate_unsupported" });
    // An explicit unlimited asks for nothing a local copy can't do.
    expect(planFileCopy("/tmp/a", "/tmp/b", { registryLoader, rateLimit: "unlimited" }).ok).toBe(true);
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
    expect(plan(path.join(dir, "a.bin"), "fast-box:/srv/a").expected).toEqual({ bytes: 128 * 1024, seconds: null });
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
    const running = runFileCopy(plan("/tmp/a", "slow-box:/srv/a"), { spawn: (() => child) as never, signals });
    await new Promise(r => setImmediate(r));
    signals.emit("SIGTERM");
    const result = await running;
    expect(child.killed).toEqual(["SIGTERM"]);
    expect(result).toMatchObject({ ok: false, failedStep: "cancelled", retainedPartial: "slow-box:/srv/.rig-partial" });
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  it("a failed paced upload names where its partial data is kept, and how to finish it", async () => {
    const child = fakeChild();
    const running = runFileCopy(plan("/tmp/a", "slow-box:/srv/dir/"), { spawn: (() => child) as never, signals: new EventEmitter() });
    child.stderr.emit("data", "rsync: connection unexpectedly closed\n");
    child.emit("close", 12);
    const result = await running;
    expect(result).toMatchObject({ ok: false, failedStep: "ssh-unreachable", retainedPartial: "slow-box:/srv/dir/.rig-partial" });
    expect(result.hint).toContain("run the same copy again");
  });

  it("ssh's keepalive giving up on a dead link reads as an unreachable host", async () => {
    const child = fakeChild();
    const running = runFileCopy(plan("/tmp/a", "slow-box:/srv/a"), { spawn: (() => child) as never, signals: new EventEmitter() });
    child.stderr.emit("data", "Timeout, server 127.0.0.1 not responding.\r\nrsync: [sender] write error: Broken pipe (32)\nrsync error: error in socket IO (code 10)\n");
    child.emit("close", 10);
    expect(await running).toMatchObject({ ok: false, failedStep: "ssh-unreachable", retainedPartial: "slow-box:/srv/.rig-partial" });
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
    expect(json.rate).toEqual({ limit: "64KiB/s", kibPerSecond: 64, origin: "host", hostId: "slow-box" });
    expect(json.expected).toMatchObject({ bytes: expect.any(Number) });
    const unset = JSON.parse((await runCommand(["/etc/hostname", "fast-box:/srv/a", "--json"])).out);
    expect(unset.rate).toEqual({ limit: "unlimited", kibPerSecond: null, origin: "unset" });
    const flag = JSON.parse((await runCommand(["/etc/hostname", "slow-box:/srv/a", "--json", "--rate-limit", "unlimited"])).out);
    expect(flag.rate).toEqual({ limit: "unlimited", kibPerSecond: null, origin: "flag" });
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
