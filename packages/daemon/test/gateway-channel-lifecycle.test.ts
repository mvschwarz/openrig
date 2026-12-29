import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatewayRoutes } from "../src/routes/gateway.js";
import { loadConfig, loadConfigOrDefaults, saveConfig, DEFAULT_CONFIG } from "../src/domain/gateway/slack/config.js";
import { createDb } from "../src/db/connection.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { addHumanFragment, loadHumanRegistry, writeProjection } from "../src/domain/gateway/human-registry.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { setSharedChannel } from "../src/domain/gateway/participants.js";
import { DispatchBuffer } from "../src/domain/gateway/dispatch-buffer.js";
import { OUTBOUND_OP } from "../src/domain/gateway/slack/outbound-driver.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const homes: string[] = [];
const databases: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  databases.splice(0).forEach((db) => db.close());
  homes.splice(0).forEach((home) => rmSync(home, { recursive: true, force: true }));
});

function fixture(opts: { registerHuman?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "channel-lifecycle-"));
  homes.push(home);
  const registerAlex = () => addHumanFragment({ entityId: "alex", class: "human", displayName: "Alex", address: "alex@external",
    connectorBindings: [{ kind: "slack", connectorRef: "main", secretsRef: "env:private-pointer", role: "primary" }],
    prefs: { deliveryClass: "B" } }, home);
  if (opts.registerHuman !== false) registerAlex();
  saveConfig({ ...DEFAULT_CONFIG, secretsEnvFile: "private-pointer", channel: "C-private" }, home);
  const restart = vi.fn();
  const db = createAllMigrationsTestDb();
  databases.push(db);
  const queueRepo = new QueueRepository(db, new EventBus(db));
  const prepare = vi.spyOn(db, "prepare");
  const selectionCount = () => prepare.mock.calls.filter(([sql]) => /SELECT qitem_id FROM queue_items/.test(sql)).length;
  const alert = (id: string, destination = "alex@external") => {
    db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body)
      VALUES (?, '2026-01-01', '2026-01-01', 'author@rig', ?, 'pending', 'fixture backlog')`).run(id, destination);
    const result = db.prepare(`INSERT INTO queue_transitions(qitem_id,ts,state,actor_session,owner_notification_level,owner_notification_kind)
      VALUES (?, '2026-01-01', 'pending', 'author@rig', 'ALERT', 'human-required')`).run(id);
    return `${id}:${result.lastInsertRowid}`;
  };
  const seen = () => [...new SeenStore(join(home, "state", "slack-outbound-seen.jsonl")).load()];
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo" as never, queueRepo as never);
    c.set("gatewaySubsystem" as never, { restart, status: () => ({ state: loadConfigOrDefaults(home).enabled ? "active" : "disabled" }) } as never);
    await next();
  });
  app.route("/", gatewayRoutes({ home }));
  const post = (verb: string, body: object = {}) => app.request(`/slack/${verb}`, {
    method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "operator@rig" }, body: JSON.stringify(body),
  });
  const receipts = () => readFileSync(join(home, "state", "human-channel-operations.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return { home, app, restart, selectionCount, alert, seen, post, receipts, queueRepo, registerAlex };
}

describe("human channel lifecycle at the daemon door", () => {
  it("preserves disabled state when the existing backlog cannot be resolved", async () => {
    const f = fixture();
    writeFileSync(join(f.home, "gateway", "humans.generated.yaml"), "invalid projection");
    const response = await f.post("enable");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "human_registry_unavailable" });
    expect(loadConfig(f.home).enabled).toBe(false);
    expect(f.restart).not.toHaveBeenCalled();
    expect(f.receipts().at(-1)).toMatchObject({ effect: "failed", after: null });
  });
  // Nobody registered yet (a fresh daemon) isn't a broken registry: there's no person's backlog to seed, so enable goes
  // ahead, as with a valid empty registry, and says a person needs registering before Slack has anyone to deliver to. A
  // broken registry still refuses (above): it can't tell whose asks are owed.
  it("enables when nobody is registered yet, seeding nothing, and says to register a person", async () => {
    const f = fixture({ registerHuman: false });
    const key = f.alert("unregistered-backlog");
    const response = await f.post("enable");
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; seeded: number; onlineStatus: string };
    expect(body).toMatchObject({ ok: true, seeded: 0 });
    expect(body.onlineStatus).toBe("slack outbound ENABLED at enable-time: 0 pre-existing alert(s) seeded as history (not reposted); no person is "
      + "registered yet, so no person's asks were seeded. Register one with a Slack binding (rig gateway human add …) so Slack has someone to "
      + "deliver to: their new alerts deliver, and so can an ask already waiting for them.");
    expect(f.seen()).toEqual([]);
    expect(loadConfig(f.home).enabled).toBe(true);
    expect(f.restart).toHaveBeenCalledTimes(1);
    // What the status says: registered later, the person's ask already waiting is a current alert that isn't seen, so the
    // next sweep offers it.
    f.registerAlex();
    const alerts = await makeQueuePorts(f.queueRepo, { loadHumanRegistry: () => loadHumanRegistry(f.home), sharedChannels: () => [] })
      .listHumanAlerts({ minimumLevel: loadConfig(f.home).minimumLevelThatPosts });
    expect(alerts.map((alert) => alert.notificationKey)).toEqual([key]);
    expect(f.seen()).not.toContain(key);
  });

  // existsSync says false for a registry it can't reach (its folder has no search permission), as for one that isn't there,
  // and a fragments' folder or projection that's there but can't be read throws. Either way it's unknown, not nobody
  // registered: enable refuses as the base did, naming the fix, and the people's backlog isn't left unseeded to post as
  // new once the registry reads again. Skipped for uid 0, which ignores file modes.
  it.skipIf(process.getuid?.() === 0).each([
    ["a folder above it can't be searched", ["gateway"], 0o600, ["gateway", "humans"]],
    ["its fragments' folder can't be listed", ["gateway", "humans"], 0o300, ["gateway", "humans"]],
    ["its projection can't be read", ["gateway", "humans.generated.yaml"], 0o000, ["gateway", "humans.generated.yaml"]],
  ] as const)("refuses, naming the fix, when the person registry can't be read: %s", async (_, target, mode, named) => {
    const f = fixture();
    f.alert("unreadable-backlog");
    chmodSync(join(f.home, ...target), mode);
    const response = await (async () => {
      try { return await f.post("enable"); } finally { chmodSync(join(f.home, ...target), 0o755); }
    })();
    expect(response.status).toBe(503);
    const body = await response.json() as { error: string; message: string };
    expect(body.error).toBe("human_registry_unavailable");
    expect(body.message).toContain(`can't read the person registry at ${join(f.home, ...named)} (EACCES)`);
    expect(body.message).toContain("give the daemon's user access to it");
    expect(body.message).not.toContain("rig gateway human add");
    expect(loadConfig(f.home).enabled).toBe(false);
    expect(f.restart).not.toHaveBeenCalled();
    expect(f.seen()).toEqual([]);
    expect(f.receipts().at(-1)).toMatchObject({ effect: "failed", after: null });
  });

  it("refuses enable and disable on a config with a typo, naming the file and leaving it unchanged", async () => {
    const f = fixture();
    const file = join(f.home, "slack-connector.json");
    const broken = readFileSync(file, "utf8").replace('"C-private",', '"C-private"');
    writeFileSync(file, broken);
    for (const [verb, body] of [["disable", { reason: "reload" }], ["enable", {}]] as const) {
      const response = await f.post(verb, body);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "slack_config_unreadable", message: expect.stringContaining(`Slack config file at ${file} is malformed`) });
    }
    expect(readFileSync(file, "utf8")).toBe(broken);
    expect(f.restart).not.toHaveBeenCalled();
    expect(existsSync(join(f.home, "state", "human-channel-operations.jsonl"))).toBe(false);
  });

  it("allows a valid empty registry to seed the backlog", async () => {
    const f = fixture({ registerHuman: false });
    f.alert("unregistered-backlog");
    expect(writeProjection(f.home).ok).toBe(true);
    const response = await f.post("enable");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, seeded: 0 });
    expect(f.seen()).toEqual([]);
    expect(loadConfig(f.home).enabled).toBe(true);
    expect(f.restart).toHaveBeenCalledTimes(1);
    expect(f.selectionCount()).toBe(1);
  });

  it("seeds the existing human backlog as history before enabling delivery", async () => {
    const f = fixture();
    const key = f.alert("existing-backlog");
    const response = await f.post("enable");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, seeded: 1 });
    expect(f.seen()).toEqual([key]);
    expect(f.selectionCount()).toBe(1);
    expect(f.restart).toHaveBeenCalledTimes(1);
    expect(loadConfig(f.home).enabled).toBe(true);
  });

  it("keeps enable no-op and disable available when the human registry is missing", async () => {
    const f = fixture({ registerHuman: false });
    saveConfig({ ...loadConfig(f.home), enabled: true }, f.home);
    const response = await f.post("enable");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ onlineStatus: expect.stringContaining("To reload, run rig daemon stop, then rig daemon start") });
    expect(f.receipts().at(-1)).toMatchObject({ effect: "no-op" });
    expect(f.restart).not.toHaveBeenCalled();
    expect((await f.post("disable", { reason: "offline maintenance" })).status).toBe(200);
    expect(loadConfig(f.home).enabled).toBe(false);
    expect(f.restart).toHaveBeenCalledTimes(1);
    expect(f.selectionCount()).toBe(0);
  });

  it("serializes concurrent enables so a repeat cannot reseed newly pending work", async () => {
    const f = fixture();
    const before = f.alert("before-enable");
    let after: string | undefined;
    f.restart.mockImplementation(() => { after = f.alert("after-enable"); });
    const responses = await Promise.all([f.post("enable"), f.post("enable")]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(await Promise.all(responses.map((response) => response.json()))).toMatchObject([{ seeded: 1 }, { seeded: 0 }]);
    expect(after).toBeDefined();
    expect(f.seen()).toEqual([before]);
    expect(f.seen()).not.toContain(after);
    expect(f.restart).toHaveBeenCalledTimes(1);
    expect(f.selectionCount()).toBe(1);
    expect(f.receipts().filter((row) => row.effect !== "started").map((row) => row.effect)).toEqual(["applied", "no-op"]);
  });
  it("attributes changes, distinguishes repeats, and requires a shutdown reason before changing state", async () => {
    const f = fixture();
    const key = f.alert("attributed-backlog");
    expect((await f.post("enable", { actor: "other@rig", reason: "resume delivery" })).status).toBe(200);
    expect(f.seen()).toEqual([key]);
    expect(loadConfig(f.home).enabled).toBe(true);
    expect((await f.post("enable", { reason: "replay" })).status).toBe(200);
    expect(f.restart).toHaveBeenCalledTimes(1);
    expect(f.selectionCount()).toBe(1);
    expect((await f.post("disable")).status).toBe(400);
    expect(loadConfig(f.home).enabled).toBe(true);
    expect((await f.post("disable", { reason: "bounded maintenance" })).status).toBe(200);
    expect((await f.post("disable", { reason: "repeat maintenance" })).status).toBe(200);
    expect(f.restart).toHaveBeenCalledTimes(2);
    const rows = f.receipts().filter((row) => row.effect !== "started");
    expect(rows.map((row) => row.effect)).toEqual(["applied", "no-op", "applied", "no-op"]);
    expect(rows[0]).toMatchObject({ actor: "operator@rig", provenance: "transport:v1", reason: "resume delivery", before: { enabled: false }, after: { enabled: true } });
    expect(rows[2]).toMatchObject({ reason: "bounded maintenance", before: { enabled: true }, after: { enabled: false } });
    expect(JSON.stringify(rows)).not.toMatch(/private-pointer|C-private|other@rig/);
  });

  it("requires a recordable actor without inventing an identity", async () => {
    const f = fixture();
    const response = await f.app.request("/slack/enable", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(response.status).toBe(400);
    expect(loadConfig(f.home).enabled).toBe(false);
    expect(f.restart).not.toHaveBeenCalled();
  });

  it("seeds only Slack-primary humans and Slack shared channels on enable without seeding Relay-primary episodes or claiming Relay buffer entries as Slack posts", async () => {
    const f = fixture();
    expect(
      addHumanFragment(
        {
          entityId: "sam",
          class: "human",
          displayName: "Sam",
          address: "sam@external",
          connectorBindings: [
            {
              kind: "relay",
              connectorRef: "wa-main",
              secretsRef: `file:${join(f.home, "relay.env")}`,
              role: "primary",
              handle: "sam_wa",
            },
          ],
          prefs: { deliveryClass: "B" },
        },
        f.home,
      ).ok,
    ).toBe(true);
    expect(
      setSharedChannel(
        "ops-room",
        {
          displayName: "Ops Room",
          channel: {
            connector: "slack",
            connectorRef: "main",
            secretsRef: "env:private-pointer",
            channelId: "COPSROOM",
          },
        },
        {},
        f.home,
      ).ok,
    ).toBe(true);

    const slackKey = f.alert("slack-backlog", "alex@external");
    const channelKey = f.alert("channel-backlog", "ops-room@external");
    const relayKey = f.alert("relay-backlog", "sam@external");

    const buffer = new DispatchBuffer(f.home);
    buffer.enqueue({
      kind: "outbound_decision",
      decisionId: "relay-pending-1",
      op: OUTBOUND_OP,
      entityBindingRef: "sam@external",
      payload: {
        qitemId: "relay-backlog",
        notificationKey: relayKey,
        destinationSession: "sam@external",
        relayConnectorRef: "wa-main",
      },
    });
    buffer.enqueue({
      kind: "outbound_decision",
      decisionId: "slack-pending-1",
      op: OUTBOUND_OP,
      entityBindingRef: "alex@external",
      payload: {
        qitemId: "earlier-slack",
        notificationKey: "earlier-slack:1",
        destinationSession: "alex@external",
      },
    });

    const response = await f.post("enable");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; seeded: number; onlineStatus: string };
    expect(body.seeded).toBe(2);
    expect(f.seen().sort()).toEqual([channelKey, slackKey].sort());
    expect(f.seen()).not.toContain(relayKey);
    // Scoped buffer read view counts only the 1 Slack decision, never claiming the Relay decision
    expect(body.onlineStatus).toContain("1 earlier undelivered post(s) wait in the replay buffer");
    // Both durable buffer entries remain intact on disk
    expect(buffer.pending().map((d) => d.decisionId)).toEqual(["relay-pending-1", "slack-pending-1"]);
  });
});
