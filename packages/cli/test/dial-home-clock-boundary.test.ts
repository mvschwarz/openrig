import { it, expect } from "vitest";
import { Command } from "commander";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostCommand } from "../src/commands/host.js";
import { HomeDialer } from "../../daemon/src/domain/hosts/home-dialer.js";
import { hostsRoutes } from "../../daemon/src/routes/hosts.js";
import type { HumanFragment } from "../../daemon/src/domain/gateway/human-registry.js";

it.each([0, -60_000])("prints this approved attempt with daemon clock offset %i ms", async offset => {
  const dir = mkdtempSync(join(tmpdir(), "dial-home-clock-"));
  const saved = { ...process.env };
  const oldExit = process.exitCode;
  const out: string[] = [], err: string[] = [];
  const log = console.log, error = console.error;
  const dialer = new HomeDialer({
    home: () => dir, token: "test-operator", localUrl: () => "http://127.0.0.1:1",
    now: () => Date.now() + offset,
    attemptDial: async () => ({ outcome: "approved", hostId: "mini" }),
    dial: async () => {},
  });
  const app = new Hono();
  app.route("/api/hosts", hostsRoutes({ bearerToken: "test-operator", homeDialer: dialer,
    // A person here approves the pairing: linking checks for one before it dials.
    humanRegistry: () => ({ ok: true, entities: [{ entityId: "ada", address: "ada@external", class: "human" } as HumanFragment] }) }));
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  if (!server.listening) await new Promise<void>(resolve => server.once("listening", resolve));
  try {
    for (const key of Object.keys(process.env)) if (/^(OPENRIG_|RIGGED_)/.test(key)) delete process.env[key];
    process.env.OPENRIG_HOME = dir;
    process.env.OPENRIG_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    console.log = (...a) => { out.push(a.join(" ")); };
    console.error = (...a) => { err.push(a.join(" ")); };
    process.exitCode = undefined;
    const cmd = new Command().exitOverride(); cmd.addCommand(hostCommand());
    await cmd.parseAsync(["node", "rig", "host", "dial-home", "http://home.invalid", "--attempt", "A".repeat(22), "--bearer", "test-operator"]);
    expect(dialer.config()?.hostId).toBe("mini");
    expect(dialer.status().lastLink?.outcome).toBe("approved");
    expect({ out: out.join("\n"), err: err.join("\n"), exitCode: process.exitCode }).toMatchObject({
      out: expect.stringContaining("Approved."), err: "", exitCode: undefined,
    });
  } finally {
    console.log = log; console.error = error; process.exitCode = oldExit;
    dialer.stop(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});
