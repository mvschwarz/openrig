// The text bridge's inbound poller and the join phrase: received messages go to the daemon as the person's alias, once
// per event id; unknown numbers stay in the bridge's own log; the one-time join phrase maps a phone to an alias.
import { afterEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { eventIdFor, SEEN_LOG_FILE } from "../src/text-bridge/bridge.js";
import { setJoinPhrase } from "../src/text-bridge/config.js";
import {
  INBOUND_TOKEN,
  JOIN_DELIVERY_ID,
  JOIN_TEXT,
  OTHER_NUMBER,
  PAT_NUMBER,
  received,
  startHarness,
  STRANGER_NUMBER,
  type Harness,
} from "./text-bridge-fakes.js";

const INBOUND = "/api/gateway/relay/inbound";
const JOINED = "/api/gateway/relay/text-route/joined";

describe("text bridge: inbound", () => {
  let h: Harness;
  afterEach(async () => { await h.close(); });

  const posts = (path: string) => h.daemon.requests.filter((r) => r.path === path);
  const seenLog = () => readFileSync(join(h.stateDir, SEEN_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

  it("forwards a text from a known number once, as the alias, with the router's id as a stable event id and no replyRef", async () => {
    h = await startHarness();
    h.router.inbox.push(received({ id: 41, body: "A7 yes" }));
    await h.bridge.pollOnce();
    await h.bridge.pollOnce();
    expect(posts(INBOUND)).toHaveLength(1);
    const post = posts(INBOUND)[0]!;
    expect(post.auth).toBe(`Bearer ${INBOUND_TOKEN}`);
    expect(post.body).toEqual({ eventId: "glinet:41", sender: { handle: "pat-phone" }, text: "A7 yes" });
    expect(seenLog()).toEqual([expect.objectContaining({ eventId: "glinet:41", status: "forwarded", alias: "pat-phone" })]);
    expect(seenLog()[0]).not.toHaveProperty("derived");
  });

  it("says in its log, once, when the router holds a received message it can't read", async () => {
    h = await startHarness();
    h.router.inbox.push({ type: 0, number: PAT_NUMBER, message: "A7 yes" });
    await h.bridge.pollOnce();
    await h.bridge.pollOnce();
    // Failure: nothing forwarded and nothing logged, so the reply vanishes unseen.
    expect(posts(INBOUND)).toHaveLength(0);
    expect(h.logs.filter((l) => l.includes("wasn't forwarded"))).toHaveLength(1);
    expect(h.logs.join("\n")).not.toContain("5550100");
  });

  it("ignores the router's own sent messages (no type)", async () => {
    h = await startHarness();
    h.router.inbox.push({ id: 7, phone_number: PAT_NUMBER, body: "[A7] orch asks: Ship the fix?", status: "2" });
    await h.bridge.pollOnce();
    expect(posts(INBOUND)).toHaveLength(0);
  });

  it("never forwards an unknown number; the bridge's log names only its last two digits", async () => {
    h = await startHarness();
    h.router.inbox.push(received({ id: 42, phone_number: STRANGER_NUMBER, body: "hello" }));
    await h.bridge.pollOnce();
    await h.bridge.pollOnce();
    expect(posts(INBOUND)).toHaveLength(0);
    const lines = h.logs.filter((l) => l.includes("unregistered number"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("ending in 99");
    expect(h.logs.join("\n")).not.toContain("5550199");
    expect(readFileSync(join(h.stateDir, SEEN_LOG_FILE), "utf8")).not.toContain("5550199");
  });

  it("retries a daemon 5xx on the next poll, then stops once accepted", async () => {
    h = await startHarness();
    h.daemon.script.push(() => ({ status: 503, body: { error: "seen_store_unavailable" } }));
    h.router.inbox.push(received({ id: 43 }));
    await h.bridge.pollOnce();
    expect(posts(INBOUND)).toHaveLength(1);
    await h.bridge.pollOnce();
    expect(posts(INBOUND)).toHaveLength(2);
    expect(posts(INBOUND)[1]!.body.eventId).toBe("glinet:43");
    await h.bridge.pollOnce();
    expect(posts(INBOUND)).toHaveLength(2);
  });

  it("marks a 409 event_conflict seen with the daemon's reason, and never sends it again", async () => {
    h = await startHarness();
    h.daemon.script.push(() => ({ status: 409, body: { error: "event_conflict", message: "eventId was already used with a different text" } }));
    h.router.inbox.push(received({ id: 44, body: "one" }));
    await h.bridge.pollOnce();
    await h.bridge.pollOnce();
    expect(posts(INBOUND)).toHaveLength(1);
    expect(seenLog()).toEqual([expect.objectContaining({ eventId: "glinet:44", status: "conflict",
      detail: "HTTP 409 event_conflict: eventId was already used with a different text" })]);
    expect(h.logs.some((l) => l.includes("event_conflict"))).toBe(true);
  });

  it("keeps a reply the daemon can't take yet (a 400 for a connector it doesn't read as a text route, a 403 for a sender it doesn't know) and sends it every poll until it's taken, logging each reason once", async () => {
    h = await startHarness();
    const refusals = [{ status: 400, body: { error: "invalid_envelope", message: "replyRef must be a non-empty string" } },
      { status: 400, body: { error: "invalid_envelope", message: "replyRef must be a non-empty string" } },
      { status: 403, body: { error: "sender_not_bound", message: "handle 'pat-phone' is not bound on 'phone-text'" } }];
    for (const refusal of refusals) h.daemon.script.push(() => refusal);
    h.router.inbox.push(received({ id: 46, body: "A7 yes" }));
    for (let poll = 0; poll < 3; poll++) await h.bridge.pollOnce();
    // Failure: the reply marked seen on the first refusal, so it is lost once the route or sender is fixed.
    expect(posts(INBOUND)).toHaveLength(3);
    expect(readdirSync(h.stateDir)).not.toContain(SEEN_LOG_FILE);
    expect(h.logs.filter((l) => l.includes("glinet:46") && l.includes("invalid_envelope"))).toHaveLength(1);
    expect(h.logs.filter((l) => l.includes("glinet:46") && l.includes("sender_not_bound"))).toHaveLength(1);
    // Fixed: the next poll's send is taken, and it's done.
    await h.bridge.pollOnce();
    expect(posts(INBOUND)).toHaveLength(4);
    expect(seenLog()).toEqual([expect.objectContaining({ eventId: "glinet:46", status: "forwarded" })]);
    await h.bridge.pollOnce();
    expect(posts(INBOUND)).toHaveLength(4);
  });

  it("derives an id only when the router gives none, marks it derived, and keeps it stable across polls", async () => {
    h = await startHarness();
    h.router.inbox.push(received({ body: "A7 no", index: 3 }));
    await h.bridge.pollOnce();
    await h.bridge.pollOnce();
    expect(posts(INBOUND)).toHaveLength(1);
    const eventId = String(posts(INBOUND)[0]!.body.eventId);
    expect(eventId).toMatch(/^glinet:d-[0-9a-f]{40}$/);
    expect(seenLog()).toEqual([expect.objectContaining({ eventId, derived: true, status: "forwarded" })]);
  });

  it("two identical messages that the router stores at different indexes are two events", async () => {
    h = await startHarness();
    h.router.inbox.push(received({ body: "ok", index: 5 }), received({ body: "ok", index: 6 }));
    await h.bridge.pollOnce();
    const ids = posts(INBOUND).map((p) => p.body.eventId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("a router id reused for a different message is a new event, not a replay", async () => {
    h = await startHarness();
    h.router.inbox.push(received({ id: 9, body: "first" }));
    await h.bridge.pollOnce();
    h.router.inbox.length = 0;
    h.router.inbox.push(received({ id: 9, body: "second", date: "2026-12-17 11:00:00" }));
    await h.bridge.pollOnce();
    expect(posts(INBOUND).map((p) => p.body.text)).toEqual(["first", "second"]);
    expect(posts(INBOUND)[1]!.body.eventId).toMatch(/^glinet:9\.r-[0-9a-f]{12}$/);
  });

});

// A pure function: outside the harness blocks, so it runs alone (their afterEach closes a harness it never starts).
describe("text bridge: event ids", () => {
  it("eventIdFor: the router's id wins; an id outside the daemon's pattern is hashed", () => {
    const msg = { id: "41", from: PAT_NUMBER, text: "x", time: null, index: null, sentAt: null };
    expect(eventIdFor("glinet", msg)).toEqual({ eventId: "glinet:41", derived: false });
    expect(eventIdFor("glinet", { ...msg, id: "a b/c" }).eventId).toMatch(/^glinet:h-[0-9a-f]{32}$/);
    expect(eventIdFor("glinet", { ...msg, id: null }).derived).toBe(true);
  });
});

describe("text bridge: join phrase", () => {
  let h: Harness;
  afterEach(async () => { await h.close(); });

  const posts = (path: string) => h.daemon.requests.filter((r) => r.path === path);
  const config = () => JSON.parse(readFileSync(h.configPath, "utf8")) as Record<string, unknown>;

  it("maps the sender to the alias (file stays 0600), clears the phrase, calls the join route once and sends its test text once", async () => {
    h = await startHarness({ people: {}, join: { alias: "pat-phone", phrase: "openrig join 4821" } });
    h.router.inbox.push(received({ id: 50, body: "  OpenRig   JOIN 4821 " }));
    await h.bridge.pollOnce();

    expect(config().people).toEqual({ "pat-phone": PAT_NUMBER });
    expect(config().join).toBeNull();
    if (process.platform !== "win32") expect(statSync(h.configPath).mode & 0o777).toBe(0o600);
    expect(posts(JOINED)).toHaveLength(1);
    expect(posts(JOINED)[0]).toMatchObject({ auth: `Bearer ${INBOUND_TOKEN}`, body: { handle: "pat-phone" } });
    expect(posts(INBOUND)).toHaveLength(0);
    expect(h.router.sent).toEqual([{ phone_number: PAT_NUMBER, body: JOIN_TEXT }]);

    await h.bridge.pollOnce();
    expect(posts(JOINED)).toHaveLength(1);
    expect(h.router.sent).toHaveLength(1);

    // Privacy: the number is only in the config, never in the bridge's state files or log.
    for (const file of readdirSync(h.stateDir)) expect(readFileSync(join(h.stateDir, file), "utf8")).not.toContain("5550100");
    expect(h.logs.join("\n")).not.toContain("5550100");
  });

  it("a phrase replaced while a poll was running is left alone: the old phrase joins no one, and the new one stays", async () => {
    h = await startHarness({ people: { "pat-phone": PAT_NUMBER }, join: { alias: "quinn-phone", phrase: "openrig join 4821" } });
    h.router.inbox.push(received({ id: 70, body: "hello", date: "2026-12-17 10:00:00" }));
    h.router.inbox.push(received({ id: 71, phone_number: OTHER_NUMBER, body: "openrig join 4821", date: "2026-12-17 10:05:00" }));
    // The setup step saves a newer phrase while the bridge is forwarding Pat's text.
    h.daemon.script.push(() => { setJoinPhrase(h.configPath, "sam-phone", "openrig join 5932"); return undefined; });
    await h.bridge.pollOnce();
    expect(posts(INBOUND).map((p) => p.body.text)).toEqual(["hello"]);
    // Failure: the newer phrase cleared, and the replaced phrase maps quinn-phone to the other phone.
    expect(config().join).toEqual({ alias: "sam-phone", phrase: "openrig join 5932" });
    expect(config().people).toEqual({ "pat-phone": PAT_NUMBER });
    expect(posts(JOINED)).toHaveLength(0);
  });

  it("the phrase again after use does nothing: from another phone it isn't forwarded; from the joined phone it's ordinary words", async () => {
    h = await startHarness({ people: {}, join: { alias: "pat-phone", phrase: "openrig join 4821" } });
    h.router.inbox.push(received({ id: 60, body: "openrig join 4821" }));
    await h.bridge.pollOnce();
    h.router.inbox.push(received({ id: 61, phone_number: OTHER_NUMBER, body: "openrig join 4821", date: "2026-12-17 10:05:00" }));
    await h.bridge.pollOnce();
    expect(config().people).toEqual({ "pat-phone": PAT_NUMBER });
    expect(posts(JOINED)).toHaveLength(1);
    expect(posts(INBOUND)).toHaveLength(0);
    expect(h.router.sent).toHaveLength(1);

    h.router.inbox.push(received({ id: 62, body: "openrig join 4821", date: "2026-12-17 10:06:00" }));
    await h.bridge.pollOnce();
    expect(posts(JOINED)).toHaveLength(1);
    expect(h.router.sent).toHaveLength(1);
    expect(posts(INBOUND).map((p) => p.body)).toEqual([{ eventId: "glinet:62", sender: { handle: "pat-phone" }, text: "openrig join 4821" }]);
  });

  it("a join the daemon couldn't take yet is retried next poll, and the test text is still sent once", async () => {
    h = await startHarness({ people: {}, join: { alias: "pat-phone", phrase: "openrig join 4821" } });
    h.daemon.script.push(() => ({ status: 503, body: { error: "human_registry_unavailable" } }));
    h.router.inbox.push(received({ id: 70, body: "openrig join 4821" }));
    await h.bridge.pollOnce();
    expect(posts(JOINED)).toHaveLength(1);
    expect(h.router.sent).toHaveLength(0);
    expect(config().join).toBeNull();

    await h.bridge.pollOnce();
    expect(posts(JOINED)).toHaveLength(2);
    expect(h.router.sent).toEqual([{ phone_number: PAT_NUMBER, body: JOIN_TEXT }]);
    await h.bridge.pollOnce();
    expect(posts(JOINED)).toHaveLength(2);
    expect(h.router.sent).toHaveLength(1);
  });

  it("the test text uses the idempotent send path, keyed by the join's deliveryId", async () => {
    h = await startHarness({ people: {}, join: { alias: "pat-phone", phrase: "openrig join 4821" } });
    h.router.inbox.push(received({ id: 80, body: "openrig join 4821" }));
    await h.bridge.pollOnce();
    const sendLog = readFileSync(join(h.stateDir, "send-log.jsonl"), "utf8");
    expect(sendLog).toContain(JOIN_DELIVERY_ID);
    const again = await h.bridge.deliver({ deliveryId: JOIN_DELIVERY_ID, handle: "pat-phone", text: JOIN_TEXT,
      payloadSha256: JSON.parse(sendLog.trim().split("\n")[0]!).payloadSha256 as string });
    expect(again).toEqual({ kind: "deduplicated" });
    expect(h.router.sent).toHaveLength(1);
  });
});
