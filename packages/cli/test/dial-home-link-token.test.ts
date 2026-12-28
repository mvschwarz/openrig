// `rig host dial-home` on a default install: the daemon makes the link's token at the first link, so the command no longer stops
// for a missing operator token; it says only what the daemon's setup says is still needed. An older daemon (no linkToken in its
// setup) is told as before. The token file stays out of `rig file copy`, like the rest of the OpenRig home.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Command } from "commander";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostCommand } from "../src/commands/host.js";
import { checkLocalPath } from "../src/lib/file-transfer.js";
import { createLinkToken, HomeDialer, linkTokenFile } from "../../daemon/src/domain/hosts/home-dialer.js";
import { hostsRoutes } from "../../daemon/src/routes/hosts.js";
import type { HumanFragment } from "../../daemon/src/domain/gateway/human-registry.js";

const ATTEMPT = "L".repeat(22);
let dir = "";
let saved: NodeJS.ProcessEnv = {};
let server: ServerType | null = null;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dial-home-link-token-"));
  saved = { ...process.env };
  // A terminal with no OpenRig token of any kind, on this machine's own OpenRig home.
  for (const key of Object.keys(process.env)) if (/^(OPENRIG_|RIGGED_)/.test(key)) delete process.env[key];
  process.env.OPENRIG_HOME = dir;
});
afterEach(async () => {
  if (server) { server.closeAllConnections?.(); await new Promise<void>((resolve) => server!.close(() => resolve())); server = null; }
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(dir, { recursive: true, force: true });
});

async function daemonAt(app: Hono): Promise<void> {
  server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  if (!server.listening) await new Promise<void>((resolve) => server!.once("listening", resolve));
  process.env.OPENRIG_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function rig(argv: string[]) {
  const out: string[] = [], err: string[] = [];
  const log = console.log, error = console.error, oldExit = process.exitCode;
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { err.push(a.join(" ")); };
  process.exitCode = undefined;
  try { const cmd = new Command().exitOverride(); cmd.addCommand(hostCommand()); await cmd.parseAsync(["node", "rig", "host", ...argv]); }
  finally { console.log = log; console.error = error; }
  const exitCode = process.exitCode as number | undefined; process.exitCode = oldExit;
  return { out: out.join("\n"), err: err.join("\n"), exitCode };
}
/** A daemon whose dial-home setup and link answers are fixed, counting the links it's sent. */
async function setupFixture(setup: Record<string, unknown>) {
  let posted = 0;
  const app = new Hono();
  app.get("/api/hosts/dial-home", (c) => c.json({ state: "off", config: null, setup: { unspent: "Nothing was sent to the home (fixture).", ...setup } }));
  app.post("/api/hosts/dial-home", (c) => { posted++; return c.json({ error: "fixture_stops_here", message: "fixture stops here" }, 409); });
  await daemonAt(app);
  return { posted: () => posted };
}

describe("rig host dial-home with the link's token made by the daemon", () => {
  it("a default install links from a terminal with no token: one command, the token file made, nothing restarted", async () => {
    const link = createLinkToken(null, () => dir);
    const dialer = new HomeDialer({ home: () => dir, token: () => link.current(), localUrl: () => "http://127.0.0.1:1",
      attemptDial: async () => ({ outcome: "approved", hostId: "mini" }), dial: async () => {} });
    const app = new Hono();
    app.route("/api/hosts", hostsRoutes({ bearerToken: null, linkToken: link, homeDialer: dialer,
      humanRegistry: () => ({ ok: true, entities: [{ entityId: "ada", address: "ada@external", class: "human" } as HumanFragment] }) }));
    await daemonAt(app);
    try {
      const r = await rig(["dial-home", "http://home.invalid", "--attempt", ATTEMPT]);
      expect(r).toMatchObject({ exitCode: undefined, err: "" });
      expect(r.out).toContain("Approved.");
      expect(dialer.status().lastLink).toMatchObject({ outcome: "approved", attempt: ATTEMPT });
      expect(existsSync(linkTokenFile(dir))).toBe(true);
      if (process.platform !== "win32") expect(statSync(linkTokenFile(dir)).mode & 0o777).toBe(0o600);
      expect(`${r.out}\n${r.err}`).not.toContain(link.current()!);
    } finally { dialer.stop(); }
  });

  it("the command says only what the daemon's setup says is missing: with linkToken, no token step", async () => {
    const NO_PERSON = "No person is registered on this machine, so nobody can be asked to approve the link.";
    const needsPerson = await setupFixture({ operatorToken: "absent", linkToken: "made-at-link", approver: { message: NO_PERSON } });
    const r = await rig(["dial-home", "https://home.example", "--attempt", ATTEMPT]);
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain(NO_PERSON);
    expect(r.err).not.toContain("operator token");
    expect(r.err).not.toContain("Before this machine can link, 2 things");
    expect(needsPerson.posted()).toBe(0);
  });

  it("with linkToken and nothing missing, the link is sent from a terminal with no token", async () => {
    const ready = await setupFixture({ operatorToken: "absent", linkToken: "made-at-link", approver: null });
    const r = await rig(["dial-home", "https://home.example", "--attempt", ATTEMPT]);
    expect(ready.posted()).toBe(1);
    expect(r.err).toContain("fixture stops here");
  });

  it("an older daemon (no linkToken) with no operator token is still told its fix, and nothing is sent", async () => {
    const older = await setupFixture({ operatorToken: "absent", tokenRemedy: "Start OpenRig with an operator token (fixture remedy).", approver: null });
    const r = await rig(["dial-home", "https://home.example", "--attempt", ATTEMPT]);
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain("Start OpenRig with an operator token (fixture remedy).");
    expect(older.posted()).toBe(0);
  });

  it("OpenRig with OPENRIG_AUTH_BEARER_TOKEN still asks this terminal for it, as before", async () => {
    const checked = await setupFixture({ operatorToken: "configured", linkToken: "environment", approver: null });
    const r = await rig(["dial-home", "https://home.example", "--attempt", ATTEMPT]);
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain("this terminal didn't present the one OpenRig started with");
    expect(checked.posted()).toBe(0);
  });

  it("help says where the token comes from, and that a later, different OPENRIG_AUTH_BEARER_TOKEN wins and needs a new link", () => {
    const dialHome = hostCommand().commands.find((c) => c.name() === "dial-home")!;
    let help = "";
    dialHome.configureOutput({ writeOut: (s) => { help += s; } });
    dialHome.outputHelp();
    const text = help.replace(/\s+/g, " ");
    expect(text).toContain("otherwise a private file OpenRig makes on the first link (secrets/link-token in the OpenRig home), with no restart");
    expect(text).toContain("If OPENRIG_AUTH_BEARER_TOKEN is later set to a different value, it wins and the home no longer recognizes this machine: link again, or set it to the file's value.");
  });
});

describe("the link token stays out of rig file copy", () => {
  it("copying the token file, or its folder, is refused like the rest of the OpenRig home", async () => {
    expect(await createLinkToken(null, () => dir).make()).toEqual({ ok: true });
    for (const operand of [linkTokenFile(dir), join(dir, "secrets"), join(dir, "secrets") + "/"]) {
      const checked = checkLocalPath(operand);
      expect(checked.ok, operand).toBe(false);
      expect(checked.ok ? "" : checked.error).toContain("resolves into the active OPENRIG_HOME");
    }
  });
});
