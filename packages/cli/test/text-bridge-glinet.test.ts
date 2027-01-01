// The GL.iNet JSON-RPC backend against a fake router: the login hash, one re-login on an expired session, refusals,
// and reading received messages under the field names a router of this kind might use (unconfirmed on a real device).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { BackendSendError } from "../src/text-bridge/backend.js";
import { createGlinetBackend, opensslPasswdCrypt, readGlinetMessage } from "../src/text-bridge/backend-glinet.js";
import { PAT_NUMBER, ROUTER_PASSWORD, ROUTER_USER, startFakeRouter, stubCrypt, type FakeRouter } from "./text-bridge-fakes.js";

function hasOpenssl(): boolean {
  try { execFileSync("openssl", ["version"], { stdio: "ignore" }); return true; } catch { return false; }
}

describe("GL.iNet backend", () => {
  let router: FakeRouter;
  beforeEach(async () => { router = await startFakeRouter(); });
  afterEach(async () => { await router.close(); });

  const backend = (password = ROUTER_PASSWORD) => createGlinetBackend({ url: router.url, username: ROUTER_USER, password: () => password,
    bus: "1-1.2", crypt: stubCrypt, timeoutMs: 3000, sendTimeoutMs: 3000 });

  it("logs in with hash-method(username:crypt:nonce), then sends with the session id", async () => {
    await backend().send(PAT_NUMBER, "hello");
    expect(router.calls.map((c) => c.method)).toEqual(["challenge", "login", "call"]);
    expect(router.calls[0]!.params).toEqual({ username: ROUTER_USER });
    expect(router.calls[2]!.params).toEqual(["sid-2", "modem", "send_sms", { bus: "1-1.2", phone_number: PAT_NUMBER, body: "hello", timeout: 60 }]);
    expect(router.sent).toEqual([{ phone_number: PAT_NUMBER, body: "hello" }]);
  });

  it("a wrong password is a definite failure: nothing was sent", async () => {
    const error = await backend("not-the-password").send(PAT_NUMBER, "hello").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackendSendError);
    expect((error as BackendSendError).definite).toBe(true);
    expect(router.sent).toHaveLength(0);
  });

  it("logs in again once when the router says the session is no longer valid", async () => {
    const b = backend();
    await b.send(PAT_NUMBER, "one");
    router.expireSessions();
    await b.send(PAT_NUMBER, "two");
    expect(router.calls.map((c) => c.method)).toEqual(["challenge", "login", "call", "call", "challenge", "login", "call"]);
    expect(router.sent.map((s) => s.body)).toEqual(["one", "two"]);
  });

  it("an err_code is a definite refusal", async () => {
    router.refuseNextSend();
    const error = await backend().send(PAT_NUMBER, "hello").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackendSendError);
    expect((error as BackendSendError).definite).toBe(true);
    expect((error as Error).message).not.toContain("5550100");
  });

  it("a lost answer after the modem took the text is NOT definite", async () => {
    router.dropNextSendAnswer();
    const error = await backend().send(PAT_NUMBER, "hello").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackendSendError);
    expect((error as BackendSendError).definite).toBe(false);
  });

  it("lists only received messages (those with a type) and reads the tolerated field names", async () => {
    router.inbox.push(
      { id: 1, type: 1, phone_number: PAT_NUMBER, body: "a", date: "2026-12-17 10:00:00" },
      { sms_id: "x2", type: "0", sender: PAT_NUMBER, text: "b", time: 1797508800 },
      { type: 1, from: PAT_NUMBER, content: "c", timestamp: "2026-12-17T10:00:00Z", index: 4 },
      { id: 3, phone_number: PAT_NUMBER, body: "sent by the router", status: "2" },
    );
    const list = await backend().listInbound();
    expect(list).toEqual([
      { id: "1", from: PAT_NUMBER, text: "a", time: "2026-12-17 10:00:00", index: null, sentAt: null },
      { id: "x2", from: PAT_NUMBER, text: "b", time: "1797508800", index: null, sentAt: new Date(1797508800 * 1000).toISOString() },
      { id: null, from: PAT_NUMBER, text: "c", time: "2026-12-17T10:00:00Z", index: "4", sentAt: "2026-12-17T10:00:00.000Z" },
    ]);
  });

  it("notes a received message it can't read, once, by its field names only; the router's own sent messages stay silent", async () => {
    router.inbox.push(
      { type: 0, name: "GMS1.0007", number: PAT_NUMBER, message: "A7 yes", date: "26-12-17 10:00:00" },
      { id: 3, phone_number: PAT_NUMBER, body: "sent by the router", status: "2" },
    );
    const notes: string[] = [];
    const b = backend();
    expect(await b.listInbound((line) => notes.push(line))).toEqual([]);
    // Failure: no note, so a reply under field names this reader doesn't know vanishes with nothing in the bridge's log.
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("its fields: date, message, name, number, type");
    expect(notes[0]).not.toContain("5550100");
    expect(notes[0]).not.toContain("A7 yes");
    await b.listInbound((line) => notes.push(line));
    expect(notes).toHaveLength(1);
  });

  it("readGlinetMessage never reads the storage index as the message's id", () => {
    expect(readGlinetMessage({ type: 1, phone_number: PAT_NUMBER, body: "x", index: 7 })).toMatchObject({ id: null, index: "7" });
    expect(readGlinetMessage({ type: 1, body: "no sender" })).toBeNull();
  });

  (hasOpenssl() ? it : it.skip)("opensslPasswdCrypt passes the password on stdin and returns the crypt line", async () => {
    const crypt = await opensslPasswdCrypt("1", "abcdefgh", "pat-pass");
    expect(crypt).toMatch(/^\$1\$abcdefgh\$\S+$/);
    expect(await opensslPasswdCrypt("1", "abcdefgh", "pat-pass")).toBe(crypt);
    expect(await opensslPasswdCrypt("1", "abcdefgh", "other-pass")).not.toBe(crypt);
  });
});
