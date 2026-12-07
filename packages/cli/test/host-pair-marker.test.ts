// rig host pair records its token file's ownership marker (as the daemon's pairing does), so rig host remove deletes the file and pairing
// the same machine again starts clean; a marker that can't be written leaves nothing half-paired. And rig host dial-home --status says
// when bytes are waiting to be sent on the live channel.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { Command } from "commander";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { hostCommand, type DoctorDeps } from "../src/commands/host.js";

const approved = (): DoctorDeps => ({
  run: async () => ({ ok: true, stdout: "", stderr: "", exitCode: 0 }) as never,
  httpGet: async () => ({ status: 200, body: JSON.stringify({ status: "approved", token: "issued-bearer" }) }),
  httpPost: async () => ({ status: 200, body: JSON.stringify({ pairId: "p-1", code: "424242", approvalQitemId: "qitem-1" }) }),
  tcpProbe: async () => "open" as const,
});
async function rig(argv: string[], deps?: DoctorDeps) {
  const out: string[] = [], err: string[] = [];
  const ol = console.log, oe = console.error, oc = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => out.push(a.join(" ")); console.error = (...a: unknown[]) => err.push(a.join(" "));
  try { const p = new Command(); p.exitOverride(); p.addCommand(hostCommand(deps)); await p.parseAsync(["node", "rig", "host", ...argv]); }
  finally { console.log = ol; console.error = oe; }
  const exitCode = process.exitCode as number | undefined; process.exitCode = oc;
  return { out: out.join("\n"), err: err.join("\n"), exitCode };
}

describe("rig host pair's ownership marker", () => {
  let dir: string, saved: string | undefined;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "pair-marker-")); saved = process.env.OPENRIG_HOME; process.env.OPENRIG_HOME = dir; });
  afterEach(() => { if (saved === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = saved; fs.rmSync(dir, { recursive: true, force: true }); });
  const token = () => path.join(dir, "secrets", "host-vps-a.token");

  it("pair writes the marker naming the token's bytes; remove deletes both; pairing the same id again works", async () => {
    expect((await rig(["pair", "vps-a:7433", "--id", "vps-a", "--timeout", "10"], approved())).exitCode).toBeUndefined();
    expect(fs.readFileSync(`${token()}.paired`, "utf8").trim()).toBe(createHash("sha256").update(fs.readFileSync(token())).digest("hex"));
    const removed = await rig(["remove", "vps-a"]);
    expect(removed.exitCode).toBeUndefined();
    expect(removed.out).toContain("deleted the token file pairing wrote");
    expect(fs.existsSync(token())).toBe(false);
    expect(fs.existsSync(`${token()}.paired`)).toBe(false);
    const again = await rig(["pair", "vps-a:7433", "--id", "vps-a", "--timeout", "10"], approved());
    expect([again.exitCode, again.err]).toEqual([undefined, ""]);
  });

  it("a marker that can't be written leaves no token file and no entry", async () => {
    fs.mkdirSync(`${token()}.paired/blocker`, { recursive: true });   // a non-empty folder where the marker goes: its rename fails
    const r = await rig(["pair", "vps-a:7433", "--id", "vps-a", "--timeout", "10"], approved());
    expect(r.exitCode).toBe(1);
    expect(r.err).toMatch(/ownership marker couldn't be written .* nothing persisted; pair again/);
    expect(fs.existsSync(token())).toBe(false);
    expect(fs.existsSync(path.join(dir, "hosts.yaml")) ? fs.readFileSync(path.join(dir, "hosts.yaml"), "utf8") : "").not.toContain("vps-a");
  });
});

describe("rig host dial-home --status", () => {
  it.each([[2048, "2048 bytes are waiting to be sent."], [0, null]])("connected with %i buffered bytes", async (bytes, line) => {
    const app = new Hono();
    app.get("/api/hosts/dial-home", (c) => c.json({ state: "connected", homeUrl: "https://home.example", hostId: "mini", since: "2026-12-06T04:00:00Z", bufferedBytes: bytes }));
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    if (!server.listening) await new Promise<void>((r) => server.once("listening", r));
    const saved = process.env.OPENRIG_URL;
    try {
      process.env.OPENRIG_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const r = await rig(["dial-home", "--status"]);
      expect(r.out).toContain("Linked to https://home.example as 'mini': connected since 2026-12-06T04:00:00Z.");
      if (line) expect(r.out).toContain(line); else expect(r.out).not.toContain("waiting to be sent");
    } finally {
      if (saved === undefined) delete process.env.OPENRIG_URL; else process.env.OPENRIG_URL = saved;
      server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

// The door PR's F1: --status says when the home's sign-in door refused the pass or redirected, instead of a plain "waiting".
describe("rig host dial-home --status: why it's waiting", () => {
  it.each([
    ["door", "the home's sign-in door refused this machine's pass"],
    ["redirect", "the home's address answered with a redirect"],
    [undefined, "waiting for the home machine"],
  ])("reason %s", async (reason, words) => {
    const app = new Hono();
    app.get("/api/hosts/dial-home", (c) => c.json({ state: "waiting", homeUrl: "https://home.example", hostId: "mini", nextDialAt: "2026-12-07T13:00:00Z", failures: 2, ...(reason ? { reason } : {}) }));
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    if (!server.listening) await new Promise<void>((r) => server.once("listening", r));
    const saved = process.env.OPENRIG_URL;
    try {
      process.env.OPENRIG_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const r = await rig(["dial-home", "--status"]);
      expect(r.out).toContain(words); expect(r.out).toContain("next try 2026-12-07T13:00:00Z");
      if (reason) expect(r.out).not.toContain("waiting for the home machine");
    } finally {
      if (saved === undefined) delete process.env.OPENRIG_URL; else process.env.OPENRIG_URL = saved;
      server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
