// remoteTerminalReach: whether this daemon can open terminals on a registered machine, decided by that machine's own terminal
// check on the credential presented (a plain GET, never an upgrade), with no guess about either side's configuration.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { remoteTerminalReach } from "../src/domain/hosts/remote-terminal.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";

const TARGET_TOKEN = "target-terminal-token-not-a-secret";
const servers: ServerType[] = [];
async function terminalRoute(token: string | null): Promise<number> {
  const app = new Hono();
  app.get("/api/terminal/:session", (c) => token && c.req.header("authorization") !== `Bearer ${token}`
    ? c.json({ error: "unauthorized" }, 401) : c.req.param("session") === "busy" ? c.text("busy", 503) : c.notFound());
  return new Promise((resolve) => { servers.push(serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))); });
}
let tokenTarget = 0, openTarget = 0;
beforeAll(async () => { tokenTarget = await terminalRoute(TARGET_TOKEN); openTarget = await terminalRoute(null); });
afterAll(() => { for (const s of servers) s.close(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("remoteTerminalReach", () => {
  it("names whether this daemon can open terminals there, without opening one", async () => {
    vi.stubEnv("PAIR_BEARER", TARGET_TOKEN);
    const hosts: HostRegistry["hosts"] = [
      { id: "pair", transport: "http", url: `http://127.0.0.1:${tokenTarget}`, bearer_env: "PAIR_BEARER" },
      { id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` },
      { id: "wrong", transport: "http", url: `http://127.0.0.1:${tokenTarget}` },
    ];
    const reach = (id: string) => remoteTerminalReach(id, "openrig-terminal-check", { loadRegistry: () => ({ ok: true, registry: { hosts } }), timeoutMs: 1500 });
    expect(await reach("pair")).toMatchObject({ ok: true, socketUrl: `ws://127.0.0.1:${tokenTarget}/api/terminal/openrig-terminal-check`, token: TARGET_TOKEN });
    expect(await reach("open")).toEqual({ ok: true, socketUrl: `ws://127.0.0.1:${openTarget}/api/terminal/openrig-terminal-check` });
    expect(await reach("wrong")).toMatchObject({ ok: false, why: "refused" });
    expect(await reach("missing")).toMatchObject({ ok: false, why: "unknown-host" });
  });

  it("never throws: a malformed entry beside a good one is a result, and the good one still reads", async () => {
    const hosts: HostRegistry["hosts"] = [
      { id: "bad", transport: "http", url: "not a url" },
      { id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` },
    ];
    const reach = (id: string, session = "openrig-terminal-check") => remoteTerminalReach(id, session, { loadRegistry: () => ({ ok: true, registry: { hosts } }), timeoutMs: 1500 });
    const both = await Promise.all([reach("bad"), reach("open")]);
    expect(both[0]).toMatchObject({ ok: false, why: "invalid-entry" });
    expect(both[1]).toMatchObject({ ok: true });
    // A server error is no capability, and no refusal either: unavailable, with the real attempt still possible.
    expect(await reach("open", "busy")).toMatchObject({ ok: false, why: "unavailable", open: { socketUrl: `ws://127.0.0.1:${openTarget}/api/terminal/busy` } });
  });
});
