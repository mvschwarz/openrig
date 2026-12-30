// #871's first step, CLI side: `rig slack setup --direct-messages`, `rig slack manifest --direct-messages`, and what
// `rig slack verify` reports about DM readiness, with the prerequisites present and missing. Verify runs against a local
// fixture server standing in for Slack; no real workspace, token or network. Synthetic fixtures only.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { slackCommand, type SlackDeps } from "../src/commands/slack.js";
import { BASELINE_REQUIRED_SCOPES, DEFAULT_CONFIG, saveConfig, type SlackConnectorConfig } from "@openrig/daemon/gateway-slack";
import { addHumanFragment } from "@openrig/daemon/gateway-human-registry";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); process.exitCode = 0; vi.unstubAllEnvs(); });
const newHome = () => { const home = mkdtempSync(join(tmpdir(), "slack-dm-cli-")); homes.push(home); return home; };
const run = (deps: SlackDeps, argv: string[]) => slackCommand(deps).parseAsync(["node", "slack", ...argv]);

describe("rig slack setup --direct-messages", () => {
  it("saves on and off, says what the app needs when turned on, and refuses another value", async () => {
    const home = newHome();
    const logs: string[] = [];
    const deps: SlackDeps = { home, log: (m) => logs.push(m), clientFactory: () => { throw new Error("setup must not contact the daemon"); } };
    await run(deps, ["setup", "--direct-messages", "on", "--actor", "fixture-operator"]);
    expect(JSON.parse(readFileSync(join(home, "slack-connector.json"), "utf8")).directMessages).toBe("on");
    expect(logs.find((l) => l.startsWith("Direct messages:"))).toContain("rig slack manifest --direct-messages");
    logs.length = 0;
    await run(deps, ["setup", "--direct-messages", "off", "--actor", "fixture-operator"]);
    expect(JSON.parse(readFileSync(join(home, "slack-connector.json"), "utf8")).directMessages).toBe("off");
    expect(logs.find((l) => l.startsWith("Direct messages:"))).toBeUndefined();
    await expect(run(deps, ["setup", "--direct-messages", "always", "--actor", "fixture-operator"])).rejects.toThrow(/directMessages must be on or off/);
  });

  it("status shows where a person's asks go", async () => {
    const home = newHome();
    const logs: string[] = [];
    const deps: SlackDeps = { home, log: (m) => logs.push(m), clientFactory: () => ({ get: async () => { throw new Error("offline"); } }) as never };
    await run(deps, ["status"]);
    expect(logs.join("\n")).toContain("direct-messages: off: asks post to the channel");
    saveConfig({ ...DEFAULT_CONFIG, directMessages: "on" }, home);
    logs.length = 0;
    await run(deps, ["status"]);
    expect(logs.join("\n")).toContain("direct-messages: on: each registered person's new asks and notices go to their DM with the app");
  });
});

describe("rig slack manifest --direct-messages (offline)", () => {
  const offline = () => {
    const logs: string[] = [];
    const deps: SlackDeps = { home: newHome(), log: (m) => logs.push(m),
      clientFactory: () => { throw new Error("manifest must not contact the daemon"); },
      fetchImpl: async () => { throw new Error("manifest must not use the network"); } };
    return { logs, deps };
  };

  it("lists the DM grants with why, the message.im event and the writable Messages tab", async () => {
    const { logs, deps } = offline();
    await run(deps, ["manifest", "--direct-messages", "--json"]);
    const out = JSON.parse(logs[0]!);
    expect(out.scopes).toEqual(expect.arrayContaining(["im:history", "im:write"]));
    expect(out.events).toContain("message.im");
    expect(out.manifest.features.app_home).toEqual({ home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false });
    expect(out.why["im:write"]).toContain("opens a person's DM");
    expect(out.why["im:history"]).toContain("message.im");
    expect(Object.values(out.why)).not.toContain("unexplained");
  });

  it("combines with --private-channel, and the default manifest stays without DMs", async () => {
    const both = offline();
    await run(both.deps, ["manifest", "--direct-messages", "--private-channel", "--json"]);
    expect(JSON.parse(both.logs[0]!).events).toEqual(["app_mention", "message.channels", "message.groups", "message.im", "reaction_added"]);
    const plain = offline();
    await run(plain.deps, ["manifest", "--json"]);
    const out = JSON.parse(plain.logs[0]!);
    expect(out.events).not.toContain("message.im");
    expect(out.scopes).not.toContain("im:write");
    expect(out.manifest.features.app_home).toBeUndefined();
  });
});

describe("rig slack verify reports DM readiness", () => {
  const DM_GRANTS = [...BASELINE_REQUIRED_SCOPES, "im:history", "im:write"];
  async function verify(opts: { directMessages?: SlackConnectorConfig["directMessages"]; grants: string[]; refuse?: Record<string, string>; json?: boolean }) {
    const home = newHome();
    saveConfig({ ...DEFAULT_CONFIG, channel: "C-fixture", ...(opts.directMessages ? { directMessages: opts.directMessages } : {}) }, home);
    for (const [entityId, handle] of [["alice", "UALICE"], ["bob", "UBOB"]] as const) {
      const added = addHumanFragment({ entityId, class: "human", displayName: entityId, address: `${entityId}@external`,
        connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary", handle }],
        prefs: { deliveryClass: "B" } }, home);
      expect(added.ok).toBe(true);
    }
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-local-fixture-only");
    const requests: string[] = [];
    const server = createServer((request, response) => {
      const pathname = new URL(request.url!, "http://fixture").pathname;
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        response.setHeader("content-type", "application/json");
        response.setHeader("x-oauth-scopes", opts.grants.join(", "));
        if (pathname === "/api/conversations.open") {
          const users = (JSON.parse(body) as { users: string }).users;
          requests.push(`${request.method} ${pathname} ${users}`);
          const refused = opts.refuse?.[users];
          response.end(JSON.stringify(refused ? { ok: false, error: refused } : { ok: true, channel: { id: `D${users.slice(1)}01` } }));
          return;
        }
        requests.push(`${request.method} ${pathname}`);
        response.end(JSON.stringify(pathname === "/api/auth.test" ? { ok: true } : { ok: true, channel: { is_member: true, is_private: false, name: "fixture" } }));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const logs: string[] = [];
    try {
      await run({ home, log: (m) => logs.push(m), fetchImpl: (url, init) => {
        const target = new URL(url);
        expect(target.hostname).toBe("slack.com");
        return fetch(`http://127.0.0.1:${port}${target.pathname}${target.search}`, init);
      } }, opts.json ? ["verify", "--json"] : ["verify"]);
      return { logs, requests, exitCode: process.exitCode ?? 0 };
    } finally {
      server.close();
      await once(server, "close");
    }
  }

  it("on, with both grants and every person's DM opening: READY, naming each DM", async () => {
    const { logs, requests, exitCode } = await verify({ directMessages: "on", grants: DM_GRANTS });
    expect(exitCode).toBe(0);
    expect(logs.at(-1)).toBe("READY");
    expect(logs).toContain("✓ DM grants: im:history, im:write");
    expect(logs).toContain("✓ DM with alice@external opens (DALICE01)");
    expect(logs).toContain("✓ DM with bob@external opens (DBOB01)");
    expect(logs.some((l) => l.startsWith("… not checkable from here: the message.im event subscription"))).toBe(true);
    expect(requests).toEqual(["POST /api/auth.test", "GET /api/conversations.info", "POST /api/conversations.open UALICE", "POST /api/conversations.open UBOB"]);
  });

  it("on, with im:write missing: NOT ready, names the grant and the manifest, and opens no DM", async () => {
    const { logs, requests, exitCode } = await verify({ directMessages: "on", grants: [...BASELINE_REQUIRED_SCOPES, "im:history"] });
    expect(exitCode).toBe(1);
    expect(logs.at(-1)).toBe("NOT ready");
    expect(logs.find((l) => l.startsWith("✗ MISSING DM grants"))).toContain("im:write");
    expect(logs.find((l) => l.startsWith("✗ MISSING DM grants"))).toContain("rig slack manifest --direct-messages");
    expect(requests.filter((r) => r.includes("conversations.open"))).toEqual([]);
  });

  it("on, with one person's DM refused: NOT ready, naming the person and Slack's error", async () => {
    const { logs, exitCode } = await verify({ directMessages: "on", grants: DM_GRANTS, refuse: { UBOB: "user_not_found" } });
    expect(exitCode).toBe(1);
    expect(logs).toContain("✗ DM with bob@external doesn't open: user_not_found");
    expect(logs).toContain("✓ DM with alice@external opens (DALICE01)");
  });

  it("on, as JSON: the DM check beside the baseline", async () => {
    const { logs } = await verify({ directMessages: "on", grants: DM_GRANTS, refuse: { UBOB: "user_not_found" }, json: true });
    const out = JSON.parse(logs[0]!);
    expect(out.ready).toBe(false);
    expect(out.directMessages).toMatchObject({ setting: "on", missingScopes: [], people: [
      { person: "alice@external", userId: "UALICE", ok: true, channel: "DALICE01" },
      { person: "bob@external", userId: "UBOB", ok: false, error: "user_not_found" },
    ] });
  });

  it("off: asks Slack nothing more; with DM grants it says replies return to a DM and how to send asks there", async () => {
    const { logs, requests, exitCode } = await verify({ grants: DM_GRANTS });
    expect(exitCode).toBe(0);
    expect(logs.at(-1)).toBe("READY");
    expect(requests).toEqual(["POST /api/auth.test", "GET /api/conversations.info"]);
    expect(logs.find((l) => l.startsWith("… direct messages are off in OpenRig"))).toContain("rig slack setup --direct-messages on");
    const json = await verify({ grants: DM_GRANTS, json: true });
    expect(JSON.parse(json.logs[0]!)).not.toHaveProperty("directMessages");
  });
});
