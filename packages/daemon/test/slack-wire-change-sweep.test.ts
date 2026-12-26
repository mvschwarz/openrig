// The daemon's Slack wire with change sweeps on (outboundChangeSweeps, as startup wires it): a post goes out soon after its
// row changes, with no hand sweep, and once. Slack HTTP and the socket are inert; the queue and the gateway are real.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { buildSlackGatewayWire } from "../src/domain/gateway/slack/slack-subsystem.js";
import type { WsLike } from "../src/domain/gateway/slack/socket-inbound.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/domain/gateway/slack/config.js";
import { resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const human = "human-founder@external";
const registry = { ok: true as const, entities: [{ entityId: "human-founder", class: "human" as const, displayName: "Founder", address: human, connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UFOUNDER" }], prefs: { deliveryClass: "A" as const } }] };
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe.each([true, false])("the Slack wire with change sweeps %s", (changeSweeps) => {
  let home: string;
  let repo: QueueRepository;
  let posts: Array<Record<string, unknown>>;
  let socket: WsLike;
  const stops: Array<() => void> = [];

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "wire-change-sweep-"));
    const db = createAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { loadHumanRegistry: () => registry });
    const secrets = join(home, "fake.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\nSLACK_APP_TOKEN=xapp-EXAMPLE-fake\n");
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-TEST", secretsEnvFile: secrets, minimumLevelThatInterrupts: "NOTICE" }, home);
    posts = [];
    const sockets: WsLike[] = [];
    const wire = buildSlackGatewayWire({
      home, queueRepo: repo, registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      log: () => {}, outboundChangeSweeps: changeSweeps,
      wsFactory: () => { const ws: WsLike = { send: () => {}, close: () => {}, onopen: null, onmessage: null, onclose: null, onerror: null }; sockets.push(ws); return ws; },
      inboundMaxConnects: 1,
      fetchImpl: async (url, init) => {
        if (url.endsWith("apps.connections.open")) return reply({ ok: true, url: "wss://fake-slack/ws" });
        if (url.includes("conversations.history") || url.includes("conversations.replies")) return reply({ ok: true, messages: [] });
        posts.push(JSON.parse(String(init?.body)));
        return reply({ ok: true, ts: `${10 + posts.length}.1` });
      },
    });
    stops.push(() => wire.stop(), () => { db.close(); rmSync(home, { recursive: true, force: true }); });
    wire.startServices?.();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    socket = sockets[0]!;
    socket.onopen?.();
  });
  afterEach(() => { for (const stop of stops.splice(0)) stop(); });

  it(changeSweeps ? "an ask parked on the person posts within about a second, once, with no hand sweep" : "off (a wire composed outside the daemon): nothing posts before the interval", async () => {
    socket.onmessage?.({ data: JSON.stringify({ envelope_id: "e-1", type: "events_api", payload: { event: { type: "message", user: "UFOUNDER", text: "Can you check the build?", ts: "1.1", channel: "C-TEST" } } }) });
    const id = `qitem-slack-inbound-${createHash("sha256").update("C-TEST:1.1").digest("hex").slice(0, 20)}`;
    await vi.waitFor(() => expect(repo.getById(id)).toBeTruthy());
    repo.update({ qitemId: id, actorSession: "operator-agent@kernel", state: "blocked", blockedOn: "human-founder@kernel", summary: "Which branch?",
      evidenceRef: "/proof/ask.md", transitionNote: "asked the person" });
    if (changeSweeps) {
      await vi.waitFor(() => expect(posts).toHaveLength(1), { timeout: 3_000 });
      expect(String(posts[0]!.text)).toContain("Which branch?");
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(posts).toHaveLength(1);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(posts).toHaveLength(0);
    }
  });
});
