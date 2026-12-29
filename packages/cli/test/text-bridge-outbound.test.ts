// The text bridge's outbound listener: the daemon POSTs a relay envelope; the bridge sends it once through the phone
// backend, idempotent by deliveryId with a durable send log. A fake GL.iNet router stands in for the hardware.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { POSSIBLY_REPEATED_PREFIX, SEND_LOG_FILE } from "../src/text-bridge/bridge.js";
import { PAT_NUMBER, postOutbound, startHarness, textEnvelope, type Harness } from "./text-bridge-fakes.js";

describe("text bridge: outbound", () => {
  let h: Harness;
  beforeEach(async () => { h = await startHarness(); });
  afterEach(async () => { await h.close(); });

  const sendLog = () => readFileSync(join(h.stateDir, SEND_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  const envelope = textEnvelope();

  it("accepts an envelope: one send to the alias's number, a durable sending-then-sent record, and a body that says custody, not arrival", async () => {
    const res = await postOutbound(h.bridgeUrl, envelope);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, deliveryId: "text:nk-1#phone-text", deduplicated: false, possiblyRepeated: false });
    expect(String(res.body.accepted)).toMatch(/custody only: it is not proof the text reached the phone/);
    expect(h.router.sent).toEqual([{ phone_number: PAT_NUMBER, body: envelope.body }]);
    const log = sendLog();
    expect(log.map((r) => r.status)).toEqual(["sending", "sent"]);
    expect(log.every((r) => r.deliveryId === "text:nk-1#phone-text" && r.handle === "pat-phone")).toBe(true);
    // The send log names the alias, never the number.
    expect(readFileSync(join(h.stateDir, SEND_LOG_FILE), "utf8")).not.toContain("5550100");
  });

  it("a replay of a sent deliveryId is deduplicated: 200, nothing sent again", async () => {
    expect((await postOutbound(h.bridgeUrl, envelope)).status).toBe(200);
    const again = await postOutbound(h.bridgeUrl, envelope);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ ok: true, deduplicated: true });
    expect(h.router.sent).toHaveLength(1);
  });

  it("a lost answer leaves the id 'sending'; the replay sends once more marked possibly repeated, then deduplicates", async () => {
    h.router.dropNextSendAnswer();
    const first = await postOutbound(h.bridgeUrl, envelope);
    expect(first.status).toBe(502);
    expect(first.body).toMatchObject({ ok: false, error: "backend_send_failed", definite: false });
    expect(h.router.sent).toHaveLength(1);
    expect(sendLog().map((r) => r.status)).toEqual(["sending"]);

    const replay = await postOutbound(h.bridgeUrl, envelope);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ ok: true, deduplicated: false, possiblyRepeated: true });
    expect(h.router.sent).toHaveLength(2);
    expect(h.router.sent[1]).toEqual({ phone_number: PAT_NUMBER, body: `${POSSIBLY_REPEATED_PREFIX}${envelope.body}` });
    expect(sendLog().at(-1)).toMatchObject({ status: "sent", possiblyRepeated: true });

    expect((await postOutbound(h.bridgeUrl, envelope)).body).toMatchObject({ deduplicated: true });
    expect(h.router.sent).toHaveLength(2);
  });

  it("a definite refusal is recorded as failed, and the replay sends plainly (no possibly-repeated prefix); the number is redacted", async () => {
    h.router.refuseNextSend();
    const first = await postOutbound(h.bridgeUrl, envelope);
    expect(first.status).toBe(502);
    expect(first.body).toMatchObject({ definite: true });
    expect(String(first.body.message)).not.toContain("5550100");
    expect(h.logs.join("\n")).not.toContain("5550100");
    const replay = await postOutbound(h.bridgeUrl, envelope);
    expect(replay.status).toBe(200);
    expect(h.router.sent).toEqual([{ phone_number: PAT_NUMBER, body: envelope.body }]);
  });

  it("a definite refusal after an attempt that may have gone out keeps the warning: the next send still says possibly repeated", async () => {
    h.router.dropNextSendAnswer();
    expect((await postOutbound(h.bridgeUrl, envelope)).body).toMatchObject({ definite: false });
    h.router.refuseNextSend();
    expect((await postOutbound(h.bridgeUrl, envelope)).body).toMatchObject({ definite: true });
    const third = await postOutbound(h.bridgeUrl, envelope);
    expect(third.status).toBe(200);
    // Failure: the refusal recorded as a plain "failed", so the third send goes out unmarked although the first may have
    // reached the phone.
    expect(third.body).toMatchObject({ ok: true, possiblyRepeated: true });
    expect(h.router.sent.at(-1)).toEqual({ phone_number: PAT_NUMBER, body: `${POSSIBLY_REPEATED_PREFIX}${envelope.body}` });
  });

  it("the same deliveryId with a different payload is a 409 and nothing more is sent", async () => {
    expect((await postOutbound(h.bridgeUrl, envelope)).status).toBe(200);
    const changed = await postOutbound(h.bridgeUrl, textEnvelope({ body: "[A7] something else" }));
    expect(changed.status).toBe(409);
    expect(changed.body).toMatchObject({ ok: false, error: "delivery_id_payload_conflict" });
    expect(h.router.sent).toHaveLength(1);
  });

  it("an alias with no number is a 422 with a clear error; nothing is sent or recorded, so a later replay can still send", async () => {
    const res = await postOutbound(h.bridgeUrl, textEnvelope({ deliveryId: "text:nk-2#phone-text", recipient: { handle: "sam-phone" } }));
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ ok: false, error: "unknown_alias", handle: "sam-phone" });
    expect(String(res.body.message)).toContain("No phone number is set for 'sam-phone'");
    expect(h.router.calls.filter((c) => c.method === "call")).toHaveLength(0);
    expect(h.router.sent).toHaveLength(0);
  });

  it("a wrong or missing bearer is a 401 and nothing is sent", async () => {
    expect((await postOutbound(h.bridgeUrl, envelope, "wrong-placeholder")).status).toBe(401);
    expect((await postOutbound(h.bridgeUrl, envelope, null)).status).toBe(401);
    expect(h.router.sent).toHaveLength(0);
  });

  it("takes POST only, and refuses an envelope that isn't protocol v1", async () => {
    expect((await fetch(h.bridgeUrl)).status).toBe(405);
    expect((await postOutbound(h.bridgeUrl, { ...envelope, v: 2 })).status).toBe(400);
    expect(h.router.sent).toHaveLength(0);
  });
});
