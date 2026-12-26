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
  // Zero is said too (a follow-up on #4499's review): "Nothing is waiting to be sent." A daemon that doesn't report it says nothing.
  it.each([[2048, "2048 bytes are waiting to be sent."], [0, "Nothing is waiting to be sent."], [undefined, null]])("connected with %s buffered bytes", async (bytes, line) => {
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

// The pairing CLI's undo takes only its own bytes, and its marker names the bytes it WROTE (#4499 follow-ups).
describe("rig host pair's own-bytes rules", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "pair-undo-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  it("undo removes the file only while it holds our bytes (or a beginning of them), and the marker only while it names them", async () => {
    const { undoPairingTokenFile, recordPairingTokenFile } = await import("../src/host-registry.js");
    const f = path.join(dir, "host-a.token"), ours = Buffer.from("issued-bearer\n");
    const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
    fs.writeFileSync(f, ours); recordPairingTokenFile(f, ours);
    expect(undoPairingTokenFile(f, ours)).toBe(true); expect(fs.existsSync(f)).toBe(false); expect(fs.existsSync(`${f}.paired`)).toBe(false);
    fs.writeFileSync(f, ours.subarray(0, 5));   // a write that stopped part-way
    expect(undoPairingTokenFile(f, ours)).toBe(true); expect(fs.existsSync(f)).toBe(false);
    fs.writeFileSync(f, "someone else's\n"); fs.writeFileSync(`${f}.paired`, `${sha("someone else's\n")}\n`);
    expect(undoPairingTokenFile(f, ours)).toBe(false);
    expect(fs.readFileSync(f, "utf8")).toBe("someone else's\n"); expect(fs.existsSync(`${f}.paired`)).toBe(true);
    // The marker hashes the bytes given, not what the file holds by then.
    fs.writeFileSync(f, "replaced meanwhile\n"); recordPairingTokenFile(f, ours);
    expect(fs.readFileSync(`${f}.paired`, "utf8").trim()).toBe(sha(ours));
  });
});

describe("rig host dial-home: the status's HTTP answer, and only this attempt's code", () => {
  async function home(handlers: (app: Hono) => void) {
    const app = new Hono(); handlers(app);
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    if (!server.listening) await new Promise<void>((r) => server.once("listening", r));
    const saved = process.env.OPENRIG_URL;
    process.env.OPENRIG_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return async () => { if (saved === undefined) delete process.env.OPENRIG_URL; else process.env.OPENRIG_URL = saved; server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); };
  }
  it("--status: a non-200 answer is an error, never rendered as 'isn't linked'", async () => {
    const done = await home((app) => app.get("/api/hosts/dial-home", (c) => c.json({ error: "not_found", message: "no such route here" }, 404)));
    try {
      const r = await rig(["dial-home", "--status"]);
      expect(r.exitCode).toBe(1); expect(r.err).toContain("no such route here"); expect(r.out).not.toContain("isn't linked");
    } finally { await done(); }
  });
  // The follow-ups review (R0-C-F1): an APPROVED attempt A, with B linking by the time the wait reads it, printed "Approved." plus B's
  // linking prompt (B's code, "approve it with rig host approve"). A finishes with A's outcome only, in text and in JSON.
  it("an approved attempt, read while another is linking: 'Approved.' and never the other attempt's code or prompt", async () => {
    const mine = "C".repeat(22), other = "D".repeat(22);
    const done = await home((app) => {
      app.post("/api/hosts/dial-home", (c) => c.json({ state: "linking" }, 202));
      app.get("/api/hosts/dial-home", (c) => c.json({ state: "linking", homeUrl: "https://home.example", code: "999999", attempt: other, lastLink: { outcome: "approved", at: "2026-12-07T12:50:00Z", attempt: mine } }));
    });
    try {
      const r = await rig(["dial-home", "https://home.example", "--attempt", mine]);
      expect(r.exitCode).toBeUndefined();
      expect(r.out).toContain("Approved."); expect(r.out).not.toContain("999999"); expect(r.out).not.toContain("rig host approve");
      const j = await rig(["dial-home", "https://home.example", "--attempt", mine, "--json"]);
      expect(JSON.parse(j.out)).toEqual({ attempt: mine, outcome: "approved", lastLink: { outcome: "approved", at: "2026-12-07T12:50:00Z", attempt: mine } });
      expect(j.out).not.toContain("999999");
    } finally { await done(); }
  });

  describe("what linking needs here is said before anything is sent", () => {
    let dir: string; const saved: Record<string, string | undefined> = {};
    const KEYS = ["OPENRIG_HOME", "OPENRIG_AUTH_BEARER_TOKEN", "OPENRIG_TERMINAL_BEARER_TOKEN"];
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "dial-setup-")); for (const k of KEYS) saved[k] = process.env[k];
      process.env.OPENRIG_HOME = dir; delete process.env.OPENRIG_AUTH_BEARER_TOKEN; delete process.env.OPENRIG_TERMINAL_BEARER_TOKEN; });
    afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } fs.rmSync(dir, { recursive: true, force: true }); });
    const attempt = "E".repeat(22);
    const TOKEN_REMEDY = "OpenRig on this machine runs without an operator token (fixture remedy: export it, restart, run again).";
    const NO_PERSON = "No person is registered on the target host, so nobody there can be asked to approve pairing. On the target, register one: rig gateway human add <entityId>. No approval row was created.";
    const UNSPENT = "Nothing was sent to the home (fixture).";
    async function daemon(setup: object, post: (c: import("hono").Context) => Response | Promise<Response> = (c) => c.json({ state: "linking" }, 202)) {
      let posted = 0;
      const done = await home((app) => {
        app.get("/api/hosts/dial-home", (c) => c.json({ state: "off", config: null, setup: { unspent: UNSPENT, ...setup } }));
        app.post("/api/hosts/dial-home", (c) => { posted++; return post(c); });
      });
      return { done, posted: () => posted };
    }

    it("a default start with no person: both fixes in one message, and the attempt isn't sent", async () => {
      const d = await daemon({ operatorToken: "absent", tokenRemedy: TOKEN_REMEDY, approver: { error: "pair_human_required", message: NO_PERSON } });
      try {
        const r = await rig(["dial-home", "https://home.example", "--attempt", attempt]);
        expect(r.exitCode).toBe(1);
        expect(r.err).toContain("Before this machine can link, 2 things on it:");
        expect(r.err).toContain(`1. ${TOKEN_REMEDY}`);
        expect(r.err).toContain("2. No person is registered on the target host");
        expect(r.err).not.toContain("No approval row was created");
        expect(r.err).toContain(UNSPENT);
        expect(d.posted()).toBe(0);
      } finally { await d.done(); }
    });

    it("OpenRig has a token and this terminal doesn't: the terminal's fix, before anything is sent", async () => {
      const d = await daemon({ operatorToken: "configured", approver: null });
      try {
        const r = await rig(["dial-home", "https://home.example", "--attempt", attempt]);
        expect(r.exitCode).toBe(1);
        expect(r.err).toContain("this terminal didn't present the one OpenRig started with");
        expect(r.err).toContain("--bearer <that token>");
        expect(r.err).toContain("rig host approve");
        expect(r.err).toContain(UNSPENT);
        expect(d.posted()).toBe(0);
      } finally { await d.done(); }
    });

    it("a token OpenRig doesn't take (401): the same fix, and the attempt is still usable", async () => {
      const d = await daemon({ operatorToken: "configured", approver: null }, (c) => c.json({ error: "unauthorized" }, 401));
      try {
        const r = await rig(["dial-home", "https://home.example", "--attempt", attempt, "--bearer", "not-the-one"]);
        expect(r.exitCode).toBe(1);
        expect(r.err).toContain("this terminal didn't present the one OpenRig started with");
        expect(r.err).toContain(UNSPENT);
        expect(d.posted()).toBe(1);
      } finally { await d.done(); }
    });

    it("an approver the daemon couldn't check is said, and the link goes ahead", async () => {
      const unknown = "Who on this machine can approve the pairing couldn't be checked (registry unreadable).";
      const d = await daemon({ operatorToken: "configured", approver: null, approverUnknown: unknown });
      try {
        const r = await rig(["dial-home", "https://home.example", "--attempt", attempt, "--bearer", "the-one"]);
        expect(r.err).toContain(`${unknown} Linking anyway: approve the code here when it shows.`);
        expect(d.posted()).toBe(1);
      } finally { await d.done(); }
    });

    it.each([500, 404])("a setup read that fails (%i) doesn't stop the link: it posts as an older daemon's would", async (status) => {
      let posted = 0;
      const done = await home((app) => {
        app.get("/api/hosts/dial-home", (c) => c.json({ error: "setup read failed" }, status as 500 | 404));
        app.post("/api/hosts/dial-home", (c) => { posted++; return c.json({ state: "linking" }, 202); });
      });
      try {
        await rig(["dial-home", "https://home.example", "--attempt", attempt, "--bearer", "the-one"]);
        expect(posted).toBe(1);
      } finally { await done(); }
    });

    it.each([
      "No person is registered on the target host, so nobody there can be asked to approve pairing.",
      "Its pairing request answered HTTP 500 with no reason given.",
    ])("a pairing this machine refused at the dial says why (%s), and that the command was used", async (why) => {
      let reads = 0;
      const done = await home((app) => {
        app.post("/api/hosts/dial-home", (c) => c.json({ state: "linking" }, 202));
        app.get("/api/hosts/dial-home", (c) => c.json(++reads === 1 ? { state: "off", config: null, setup: { operatorToken: "configured", approver: null, unspent: UNSPENT } }
          : { state: "off", config: null, lastLink: { outcome: "failed", at: "2026-12-12T10:00:00Z", attempt, why } }));
      });
      try {
        const r = await rig(["dial-home", "https://home.example", "--attempt", attempt, "--bearer", "the-one"]);
        expect(r.exitCode).toBe(1);
        expect(r.err).toContain(`The link didn't complete (failed): this machine refused the pairing. ${why}`);
        expect(r.err).toContain("make a new link command on the home machine: this one was used");
      } finally { await done(); }
    });

    it("a link whose connection never opened says what refused it and that the command is unused, or what answered instead", async () => {
      const unreached = "https://home.example refused the connection (HTTP 403 from Cloudflare). Nothing reached the home, so this link command is still unused. Try from another network, or ask whoever runs that machine, then run the same command again while it's under 10 minutes old.";
      const notOpened = "The home answered, but the link's connection didn't open. This link command may have been used or expired (make a new one on the home), or something in front of the home doesn't pass WebSocket connections (ask whoever runs it).";
      for (const [outcome, why, said] of [["unreached", unreached, `The link didn't start: ${unreached}`], ["not-opened", notOpened, `The link didn't start: ${notOpened}`]] as const) {
        let reads = 0;
        const done = await home((app) => {
          app.post("/api/hosts/dial-home", (c) => c.json({ state: "linking" }, 202));
          app.get("/api/hosts/dial-home", (c) => c.json(++reads === 1 ? { state: "off", config: null, setup: { operatorToken: "configured", approver: null, unspent: UNSPENT } }
            : { state: "off", config: null, lastLink: { outcome, at: "2026-12-12T10:00:00Z", attempt, why } }));
        });
        try {
          const r = await rig(["dial-home", "https://home.example", "--attempt", attempt, "--bearer", "the-one"]);
          expect(r.exitCode).toBe(1);
          expect(r.err).toContain(said);
          expect(r.err).not.toContain("(closed)");
          expect(r.err).not.toContain("this machine refused the pairing");
        } finally { await done(); }
      }
    });
  });

  it("the waiter never shows another attempt's code; this attempt's outcome comes from lastLink", async () => {
    const mine = "A".repeat(22), other = "B".repeat(22);
    const done = await home((app) => {
      app.post("/api/hosts/dial-home", (c) => c.json({ state: "linking" }, 202));
      app.get("/api/hosts/dial-home", (c) => c.json({ state: "linking", homeUrl: "https://home.example", code: "999999", attempt: other, lastLink: { outcome: "expired", at: "2026-12-07T10:00:00Z", attempt: mine } }));
    });
    try {
      const r = await rig(["dial-home", "https://home.example", "--attempt", mine]);
      expect(r.out).not.toContain("999999");
      expect(r.exitCode).toBe(1); expect(r.err).toContain("The attempt expired before it was approved");
    } finally { await done(); }
  });
});
