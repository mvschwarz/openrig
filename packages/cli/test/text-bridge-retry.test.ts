// Retry custody and attribution survive a bridge restart. All services and phone data are the existing loopback fakes.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createTextBridge, POSSIBLY_REPEATED_PREFIX, SEEN_LOG_FILE } from "../src/text-bridge/bridge.js";
import { createGlinetBackend } from "../src/text-bridge/backend-glinet.js";
import { loadBridgeConfig, setJoinPhrase } from "../src/text-bridge/config.js";
import { canonicalSha256 } from "../src/text-bridge/state-log.js";
import { INBOUND_TOKEN, OUTBOUND_TOKEN, JOIN_DELIVERY_ID, JOIN_TEXT, PAT_NUMBER, ROUTER_PASSWORD, ROUTER_USER,
  received, startHarness, stubCrypt, writePrivate, type Harness } from "./text-bridge-fakes.js";

const INBOUND = "/api/gateway/relay/inbound";
const ALIAS_LOG = "inbound-aliases.jsonl";
describe("text bridge: durable retry custody", () => {
  let h: Harness;
  afterEach(async () => { await h?.bridge.stop(); await h?.close(); });
  const changePeople = (people: Record<string, string>) => {
    const cfg = JSON.parse(readFileSync(h.configPath, "utf8")); cfg.people = people; writePrivate(h.configPath, JSON.stringify(cfg));
  };
  const restart = async () => {
    await h.bridge.stop();
    const loaded = loadBridgeConfig(h.configPath); if (!loaded.ok) throw new Error(loaded.error);
    h.bridge = createTextBridge({ configPath: h.configPath, config: loaded.config,
      tokens: { outboundToken: OUTBOUND_TOKEN, inboundToken: INBOUND_TOKEN }, autoPoll: false, log: (line) => h.logs.push(line),
      backend: createGlinetBackend({ url: h.router.url, username: ROUTER_USER, password: () => ROUTER_PASSWORD, bus: "1-1.2", crypt: stubCrypt, timeoutMs: 3000, sendTimeoutMs: 3000 }) });
  };
  const renamedJoin = () => ({ status: 200, body: { joined: true, deliveryId: JOIN_DELIVERY_ID, text: JOIN_TEXT.replace("Pat", "Renamed Pat") } });

  it("a newly consumed join phrase sends a fresh test after the first was accepted, including after restart", async () => {
    h = await startHarness({ people: {}, join: { alias: "pat-phone", phrase: "openrig join 4821" } });
    const tests = new Map<unknown, { deliveryId: string; text: string }>();
    const joined = (_path: string, body: Record<string, unknown>) => {
      if (!tests.has(body.eventId)) {
        const code = tests.size === 0 ? "A2" : "A3";
        tests.set(body.eventId, { deliveryId: `test-join-${tests.size}`, text: `Reply ${code} OK to confirm.` });
      }
      return { status: 200, body: { joined: true, ...tests.get(body.eventId)! } };
    };
    h.daemon.script.push(joined);
    h.router.inbox.push(received({ id: 101, body: "openrig join 4821" }));
    await h.bridge.pollOnce();
    expect(h.router.sent.map((s) => s.body)).toEqual(["Reply A2 OK to confirm."]);

    // The backend accepted the first test, but the person never received it. They use a NEW setup phrase.
    setJoinPhrase(h.configPath, "pat-phone", "openrig join 5932");
    await restart();
    h.daemon.script.push(joined);
    h.router.inbox.push(received({ id: 102, body: "openrig join 5932" }));
    await h.bridge.pollOnce();
    // Failure: the first test's id is deduplicated and the new enrollment sends nothing.
    expect(h.router.sent.map((s) => s.body)).toEqual(["Reply A2 OK to confirm.", "Reply A3 OK to confirm."]);
    expect(h.daemon.requests.map((r) => r.body.eventId)).toEqual(["glinet:101", "glinet:102"]);
    await h.bridge.pollOnce();
    expect(h.router.sent).toHaveLength(2);
  });

  it("retries one persisted join event with the same identity and test code across refusal and restart", async () => {
    h = await startHarness({ people: {}, join: { alias: "pat-phone", phrase: "openrig join 4821" } });
    h.router.inbox.push(received({ id: 103, body: "openrig join 4821" }));
    h.router.refuseNextSend();
    await h.bridge.pollOnce();
    expect(h.router.sent).toHaveLength(0);
    await restart();
    h.daemon.script.push(renamedJoin);
    await h.bridge.pollOnce();
    expect(h.daemon.requests.map((r) => r.body.eventId)).toEqual(["glinet:103", "glinet:103"]);
    expect(h.router.sent.map((s) => s.body)).toEqual([JOIN_TEXT]);
    const sent = readFileSync(join(h.stateDir, "send-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(new Set(sent.map((r) => r.deliveryId))).toEqual(new Set([JOIN_DELIVERY_ID]));
    await h.bridge.pollOnce();
    expect(h.router.sent).toHaveLength(1);
  });

  it("replays the first join test payload after definite refusal, a display-name edit and restart", async () => {
    h = await startHarness({ people: {}, join: { alias: "pat-phone", phrase: "openrig join 4821" } });
    h.router.inbox.push(received({ id: 91, body: "openrig join 4821" }));
    h.router.refuseNextSend(); await h.bridge.pollOnce();
    expect(h.router.sent).toHaveLength(0);
    h.daemon.script.push(renamedJoin); await restart(); await h.bridge.pollOnce();
    expect(h.router.sent).toEqual([{ phone_number: PAT_NUMBER, body: JOIN_TEXT }]);
    await h.bridge.pollOnce(); expect(h.router.sent).toHaveLength(1);
  });

  it("keeps the possibly-repeated warning and original join words after a lost answer and restart", async () => {
    h = await startHarness({ people: {}, join: { alias: "pat-phone", phrase: "openrig join 4821" } });
    h.router.inbox.push(received({ id: 92, body: "openrig join 4821" }));
    h.router.dropNextSendAnswer(); await h.bridge.pollOnce();
    h.daemon.script.push(renamedJoin); await restart(); await h.bridge.pollOnce();
    expect(h.router.sent.map((s) => s.body)).toEqual([JOIN_TEXT, `${POSSIBLY_REPEATED_PREFIX}${JOIN_TEXT}`]);
  });

  it("keeps the existing already-verified shortcut when a pending test's first send had an uncertain answer", async () => {
    h = await startHarness({ people: {}, join: { alias: "pat-phone", phrase: "openrig join 4821" } });
    h.router.inbox.push(received({ id: 98, body: "openrig join 4821" }));
    h.router.dropNextSendAnswer(); await h.bridge.pollOnce();
    h.daemon.script.push(() => ({ status: 200, body: { alreadyVerified: true } }));
    await restart(); await h.bridge.pollOnce();
    expect(h.router.sent.map((s) => s.body)).toEqual([JOIN_TEXT]);
  });

  it("does not complete a legacy join merely because its payload conflicts with an unaccepted send", async () => {
    h = await startHarness({ join: { alias: "pat-phone", phrase: "openrig join 4821" } });
    h.router.refuseNextSend();
    await h.bridge.deliver({ deliveryId: JOIN_DELIVERY_ID, handle: "pat-phone", text: "older words",
      payloadSha256: canonicalSha256({ join: true, deliveryId: JOIN_DELIVERY_ID, handle: "pat-phone", text: "older words" }) });
    h.router.inbox.push(received({ id: 93, body: "openrig join 4821" })); await h.bridge.pollOnce(); await h.bridge.pollOnce();
    expect(h.router.sent).toHaveLength(0);
    const records = readFileSync(join(h.stateDir, SEEN_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(records.at(-1).status).toBe("join-pending");
  });

  it("sends no join test until its original payload can be saved durably", async () => {
    h = await startHarness({ people: {}, join: { alias: "pat-phone", phrase: "openrig join 4821" } });
    const blocked = join(h.stateDir, SEEN_LOG_FILE); mkdirSync(blocked);
    h.router.inbox.push(received({ id: 94, body: "openrig join 4821" })); await h.bridge.pollOnce();
    expect(h.router.sent).toHaveLength(0);
    rmSync(blocked, { recursive: true }); await h.bridge.pollOnce();
    expect(h.router.sent).toEqual([{ phone_number: PAT_NUMBER, body: JOIN_TEXT }]);
  });

  it("pins the first sender alias across number reassignment, restart and a later403", async () => {
    h = await startHarness();
    h.daemon.script.push(() => ({ status: 503, body: { error: "registry_unavailable" } }));
    h.router.inbox.push(received({ id: 95 })); await h.bridge.pollOnce();
    changePeople({ "sam-phone": PAT_NUMBER }); await restart();
    h.daemon.script.push(() => ({ status: 403, body: { error: "sender_not_bound" } }));
    await h.bridge.pollOnce(); await h.bridge.pollOnce(); await h.bridge.pollOnce();
    const posts = h.daemon.requests.filter((r) => r.path === INBOUND);
    expect(posts).toHaveLength(3);
    expect(posts.map((r) => r.body.sender)).toEqual(Array(3).fill({ handle: "pat-phone" }));
    expect(new Set(posts.map((r) => r.body.eventId))).toEqual(new Set(["glinet:95"]));
    for (const file of readdirSync(h.stateDir)) expect(readFileSync(join(h.stateDir, file), "utf8")).not.toContain("5550100");
  });

  it("does not post an inbound reply until its alias is saved; it remains retryable", async () => {
    h = await startHarness(); const blocked = join(h.stateDir, ALIAS_LOG); mkdirSync(blocked);
    h.router.inbox.push(received({ id: 96 })); await h.bridge.pollOnce();
    expect(h.daemon.requests.filter((r) => r.path === INBOUND)).toHaveLength(0);
    rmSync(blocked, { recursive: true }); await h.bridge.pollOnce();
    expect(h.daemon.requests.filter((r) => r.path === INBOUND)).toHaveLength(1);
  });

  it("a backend slot reused while its first message is pending is a new event with its own alias", async () => {
    h = await startHarness();
    h.daemon.script.push(() => ({ status: 503, body: {} }));
    h.router.inbox.push(received({ id: 97, body: "A7 yes" })); await h.bridge.pollOnce();
    changePeople({ "sam-phone": PAT_NUMBER });
    h.router.inbox.splice(0, 1, received({ id: 97, body: "A7 no" })); await h.bridge.pollOnce();
    const posts = h.daemon.requests.filter((r) => r.path === INBOUND);
    expect(posts[1]!.body.sender).toEqual({ handle: "sam-phone" });
    expect(posts[1]!.body.eventId).not.toBe(posts[0]!.body.eventId);
  });
});
