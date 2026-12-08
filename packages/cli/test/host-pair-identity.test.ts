// A successful rig host pair learns the paired host's own id through doctor's identity check (doctorLegs: its /healthz
// selfHostId, recorded by learnHostBinding), so a reply line naming that id resolves to the new entry without a separate
// rig host doctor. When the id can't be learned now, the pairing stands and the remaining step is said; nothing is refused.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Command } from "commander";
import { hostCommand, type DoctorDeps } from "../src/commands/host.js";

describe("rig host pair learns the paired host's id", () => {
  let dir: string;
  let savedHome: string | undefined;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostpair-id-")); savedHome = process.env.OPENRIG_HOME; process.env.OPENRIG_HOME = dir; });
  afterEach(() => { if (savedHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = savedHome; fs.rmSync(dir, { recursive: true, force: true }); });

  async function capture(fn: () => Promise<void>) {
    const out: string[] = []; const err: string[] = [];
    const ol = console.log; const oe = console.error; const oc = process.exitCode;
    process.exitCode = undefined;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    console.error = (...a: unknown[]) => err.push(a.join(" "));
    try { await fn(); } finally { console.log = ol; console.error = oe; }
    const exitCode = process.exitCode as number | undefined;
    process.exitCode = oc;
    return { out: out.join("\n"), err, exitCode };
  }

  /** A target that approves at once; `healthz` answers the identity read made after the entry is written. */
  function deps(healthz: () => Promise<{ status: number; body: string }>) {
    const learned: Array<[string, string, string]> = [];
    const d: DoctorDeps = {
      run: async () => ({ ok: true, stdout: "", stderr: "", exitCode: 0 }) as never,
      httpGet: async (url) => url.endsWith("/healthz") ? healthz()
        : { status: 200, body: JSON.stringify({ status: "approved", token: "issued-bearer" }) },
      httpPost: async () => ({ status: 200, body: JSON.stringify({ pairId: "p-1", code: "424242", approvalQitemId: "qitem-1" }) }),
      tcpProbe: async () => "open" as const,
      learnHostBinding: (alias, observedHostId, observedUrl) => {
        learned.push([alias, observedHostId, observedUrl]);
        return { outcome: "bound", binding: { hostId: observedHostId, firstObservedAt: "t", lastObservedAt: "t", observedUrl } } as never;
      },
    };
    return { d, learned };
  }
  const run = (d: DoctorDeps, argv: string[]) => {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(hostCommand(d));
    return prog.parseAsync(["node", "rig", "host", ...argv]);
  };

  it("learns the id from the paired daemon's health check and says so, with no separate doctor step", async () => {
    const { d, learned } = deps(async () => ({ status: 200, body: JSON.stringify({ ok: true, selfHostId: "host-91a681c0" }) }));
    const r = await capture(() => run(d, ["pair", "127.0.0.1:44100", "--id", "c4home", "--timeout", "10"]));
    expect(r.exitCode).toBeUndefined();
    expect(learned).toEqual([["c4home", "host-91a681c0", "http://127.0.0.1:44100"]]);
    expect(r.out).toContain("Paired. Host 'c4home' registered");
    expect(r.out).toContain("Its host id: learned host identity 'host-91a681c0' (first contact)");
    expect(r.out).not.toContain("rig host doctor");
  });

  it.each([
    ["the health check can't be reached", async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:44100"); }, "daemon unreachable"],
    ["the health check names no id (an older daemon)", async () => ({ status: 200, body: JSON.stringify({ ok: true }) }), "its health check named no host id"],
  ] as const)("when %s, the pairing stands and the remaining step is said", async (_case, healthz, why) => {
    const { d, learned } = deps(healthz);
    const r = await capture(() => run(d, ["pair", "127.0.0.1:44100", "--id", "c4home", "--timeout", "10"]));
    expect(r.exitCode).toBeUndefined();
    expect(learned).toEqual([]);
    expect(fs.readFileSync(path.join(dir, "hosts.yaml"), "utf8")).toContain("id: c4home");
    expect(r.out).toContain("Paired. Host 'c4home' registered");
    expect(r.out).toContain(`Its host id isn't learned yet (`);
    expect(r.out).toContain(why);
    expect(r.out).toContain("run rig host doctor c4home, so replies that name it resolve here.");
  });

  it("an entry listed earlier that answers for the learned id keeps the replies: pairing stands and says where they go, with doctor's fix", async () => {
    const { d } = deps(async () => ({ status: 200, body: JSON.stringify({ ok: true, selfHostId: "host-91a681c0" }) }));
    d.replyRoute = () => ({ id: "oldhome", transport: "http", url: "http://10.0.0.5:7433", hostId: "host-91a681c0" }) as never;
    const r = await capture(() => run(d, ["pair", "127.0.0.1:44100", "--id", "c4home", "--timeout", "10"]));
    expect(r.exitCode).toBeUndefined();
    expect(r.out).toContain("Its host id: learned host identity 'host-91a681c0' (first contact).");
    expect(r.out).toContain("Replies don't reach this entry yet: replies addressed @host-91a681c0 go to 'oldhome', not 'c4home'");
    expect(r.out).toContain("To fix: run rig host doctor oldhome;");
  });

  it("--json carries the reply route doctor reported with the learned id", async () => {
    const { d } = deps(async () => ({ status: 200, body: JSON.stringify({ ok: true, selfHostId: "host-91a681c0" }) }));
    d.replyRoute = () => ({ id: "oldhome", transport: "http", url: "http://10.0.0.5:7433", hostId: "host-91a681c0" }) as never;
    const r = await capture(() => run(d, ["pair", "127.0.0.1:44100", "--id", "c4home", "--timeout", "10", "--json"]));
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, identity: { learned: true,
      replyRoute: { detail: expect.stringContaining("go to 'oldhome'"), fix: expect.stringContaining("rig host doctor oldhome") } } });
  });

  it("when the learned id routes to the new entry, nothing more is said", async () => {
    const { d } = deps(async () => ({ status: 200, body: JSON.stringify({ ok: true, selfHostId: "host-91a681c0" }) }));
    d.replyRoute = () => ({ id: "c4home", transport: "http", url: "http://127.0.0.1:44100" }) as never;
    const r = await capture(() => run(d, ["pair", "127.0.0.1:44100", "--id", "c4home", "--timeout", "10"]));
    expect(r.out).toContain("reply hints ending @host-91a681c0 now resolve to 'c4home'");
    expect(r.out).not.toContain("Replies don't reach this entry yet");
    expect(r.out).not.toContain("rig host doctor");
  });

  it("--json carries what the identity check said", async () => {
    const { d } = deps(async () => ({ status: 200, body: JSON.stringify({ ok: true, selfHostId: "host-91a681c0" }) }));
    const r = await capture(() => run(d, ["pair", "127.0.0.1:44100", "--id", "c4home", "--timeout", "10", "--json"]));
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, entry: { id: "c4home", transport: "http" }, identity: { learned: true } });
  });
});
