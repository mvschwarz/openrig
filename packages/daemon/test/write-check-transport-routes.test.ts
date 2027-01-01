// The optional write check (queue.write_check) on the local send and broadcast routes: off by default, one allow and one
// refuse each, the checker's input holding what the route will type (the derived sender and target), an unsigned send
// still allowed and shown as unsigned, and a target that moves during the check refused.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { transportRoutes } from "../src/routes/transport.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import type { WriteCheckRunner, WriteCheckVerdict } from "../src/domain/write-check.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const CHECKER = '["/usr/local/bin/example-write-check"]';
const ALPHA = "alpha@example-rig";
const GAMMA = "gamma@example-rig";

interface Input { op: string; actor: { session: string | null; signed: boolean; provenance: string | null }; target: Record<string, unknown>; fields: Record<string, unknown>;
  truncation: null | { limitBytes: number; fields: Record<string, { originalBytes: number; keptBytes: number }> } }

let db: Database.Database;
let calls: Input[];
let inputBytes: number[];
let typed: string[];
let setting: string;
let decide: (input: Input) => WriteCheckVerdict;
let resolveAs: string;
let app: Hono;

beforeEach(() => {
  setSelfHostId("host-a");
  db = createAllMigrationsTestDb();
  calls = [];
  inputBytes = [];
  typed = [];
  setting = CHECKER;
  decide = () => ({ verdict: "allow" });
  resolveAs = GAMMA;
  const transport = {
    resolveSessions: async () => ({ ok: true, sessions: [{ sessionName: resolveAs }] }),
    send: async (session: string, text: string) => { typed.push(text); return { ok: true, sessionName: session, sent: true, verified: false }; },
    broadcast: async (target: { sessions?: string[] }, text: string) => { typed.push(text);
      return { sent: 1, total: 1, failed: 0, results: (target.sessions ?? []).map((sessionName) => ({ sessionName, ok: true })) }; },
  } as unknown as SessionTransport;
  const runner: WriteCheckRunner = async (_argv, json, opts) => {
    const input = JSON.parse(json) as Input;
    calls.push(input);
    inputBytes.push(Buffer.byteLength(json, "utf8"));
    const verdict = decide(input);
    opts.onExit?.();
    return { verdict, exitCode: null, signal: null, ms: 1 };
  };
  app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("db", db);
    set("sessionTransport", transport);
    set("settingsStore", { resolveOne: (key: string) => ({ value: key === "queue.write_check" ? setting : "" }) });
    set("writeCheckRunner", runner);
    set("hostRegistryLoader", () => ({ ok: true, registry: { hosts: [] } }));
    set("hostBindingsLoader", () => ({ version: 1, bindings: {} }));
    set("dialHomeLoader", () => null);
    await next();
  });
  app.route("/api/transport", transportRoutes());
});
afterEach(() => { setSelfHostId(null); db.close(); });

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(`/api/transport${url}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("send and broadcast (tests 1, 3, 9)", () => {
  it("off by default: no check on send or broadcast, and the answer is unchanged", async () => {
    setting = "";
    const sent = await post("/send", { session: GAMMA, text: "hello" }, { "X-OpenRig-Session": ALPHA });
    expect(sent.status).toBe(200);
    expect(await sent.json()).not.toHaveProperty("advisories");
    expect((await post("/broadcast", { sessions: [GAMMA], text: "hello all" }, { "X-OpenRig-Session": ALPHA })).status).toBe(200);
    expect(calls).toEqual([]);
  });

  it("send: allowed with the sender, target and text it will type; refused types nothing", async () => {
    expect((await post("/send", { session: GAMMA, text: "hello there" }, { "X-OpenRig-Session": ALPHA })).status).toBe(200);
    expect(calls[0]).toMatchObject({ op: "transport.send", actor: { session: ALPHA, signed: true },
      fields: { sender: ALPHA, session: GAMMA, resolved: [GAMMA], text: "hello there" } });
    decide = () => ({ verdict: "refuse", reason: "quiet hours" });
    const before = typed.length;
    const res = await post("/send", { session: GAMMA, text: "again" }, { "X-OpenRig-Session": ALPHA });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, sent: false, error: "write_check_refused", refusedBy: "host-a", reason: "quiet hours" });
    expect(typed.length).toBe(before);
  });

  it("broadcast: allowed with the derived sender and target; refused sends to no one", async () => {
    expect((await post("/broadcast", { sessions: [GAMMA], text: "hello all", envelopeSender: "someone-else@example-rig" }, { "X-OpenRig-Session": ALPHA })).status).toBe(200);
    // The From: is derived from the transport identity, never the body's envelopeSender.
    expect(calls[0]).toMatchObject({ op: "transport.broadcast", fields: { sender: ALPHA, envelopeSender: ALPHA, target: { sessions: [GAMMA] }, text: "hello all" } });
    decide = () => ({ verdict: "refuse", reason: "no fan-out today" });
    const before = typed.length;
    expect((await post("/broadcast", { sessions: [GAMMA], text: "again" }, { "X-OpenRig-Session": ALPHA })).status).toBe(409);
    expect(typed.length).toBe(before);
  });

  it("an unsigned send is still allowed, and the checker sees signed: false (test 9)", async () => {
    const res = await post("/send", { session: GAMMA, text: "who am I" });
    expect(res.status).toBe(200);
    expect(calls[0]!.actor).toEqual({ session: null, signed: false, provenance: null });
    expect(calls[0]!.fields).toMatchObject({ sender: null });
  });

  it("a failed-open check lets the send go and the answer carries the advisory", async () => {
    decide = () => ({ verdict: "fail-open", message: "timed out after 2000 ms" });
    const res = await post("/send", { session: GAMMA, text: "hello" }, { "X-OpenRig-Session": ALPHA });
    expect(res.status).toBe(200);
    expect((await res.json() as { advisories: unknown[] }).advisories).toEqual([
      { code: "write_check_failed_open", host: "host-a", message: "write check failed open on host-a: timed out after 2000 ms" }]);
  });

  it("a large local send (text and exactText over the input limit) is checked truncated, not refused, and typed whole (test 18)", async () => {
    const message = "m".repeat(300_000);
    const text = `From: ${ALPHA}\n---\n${message}\n---\nreply line`;
    const res = await post("/send", { session: GAMMA, text, exactText: message }, { "X-OpenRig-Session": ALPHA });
    expect(res.status).toBe(200);
    expect(await res.json()).not.toMatchObject({ error: "write_check_input_too_large" });
    expect(calls).toHaveLength(1);
    expect(inputBytes[0]).toBeLessThanOrEqual(262_144);
    // The message alone (exactText) is cut first; the envelope the daemon types is cut only as far as it must be.
    expect(calls[0]!.truncation).toMatchObject({ limitBytes: 262_144, fields: {
      exactText: { originalBytes: 300_000, keptBytes: 0 },
      text: { originalBytes: Buffer.byteLength(text, "utf8") } } });
    expect(text.startsWith(calls[0]!.fields.text as string)).toBe(true);
    expect(calls[0]!.truncation!.fields.text!.keptBytes).toBeGreaterThan(200_000);
    // What is typed is the whole text: only the checker's copy was cut.
    expect(typed).toEqual([text]);
  });

  it("a checker that refuses a truncated send refuses it: size never fails open (test 18)", async () => {
    decide = (input) => input.truncation ? { verdict: "refuse", reason: "too long to judge" } : { verdict: "allow" };
    const message = "m".repeat(300_000);
    const res = await post("/send", { session: GAMMA, text: `From: ${ALPHA}\n---\n${message}`, exactText: message }, { "X-OpenRig-Session": ALPHA });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "write_check_refused", reason: "too long to judge" });
    expect(typed).toEqual([]);
  });

  it("a target that moves while the check runs is refused write_check_target_changed", async () => {
    decide = () => { resolveAs = "delta@example-rig"; return { verdict: "allow" }; };
    const res = await post("/send", { session: GAMMA, text: "hello" }, { "X-OpenRig-Session": ALPHA });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "write_check_target_changed" });
    expect(typed).toEqual([]);
  });
});
