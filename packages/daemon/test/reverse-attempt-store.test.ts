// The home's side of an approved attempt writes three things that must change together: the token file, its ownership marker, and the
// registry entry. Any step that fails puts the previous file and marker back (none, for a first pairing), so a failed attempt leaves the
// previous grant working and nothing half-written; a file at pairing's path that pairing didn't write is never overwritten; ids the
// registry reserves are refused before anyone is asked. And on the machine's side, the home's word alone never links it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

// Failures are injected by path: the module under test imports node:fs, so it sees these wrappers.
const fail = { rename: null as null | ((to: string) => boolean), write: null as null | ((p: string) => boolean) };
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    renameSync: (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => { if (fail.rename?.(String(to))) throw new Error("injected rename failure"); return real.renameSync(from, to); },
    writeFileSync: (p: import("node:fs").PathOrFileDescriptor, d: string | NodeJS.ArrayBufferView, o?: import("node:fs").WriteFileOptions) => { if (fail.write?.(String(p))) throw new Error("injected write failure"); return real.writeFileSync(p, d, o); },
  };
});

const { ReverseAttempts, runAttemptDial } = await import("../src/domain/hosts/reverse-attempt.js");
const { ReverseChannelHub } = await import("../src/domain/hosts/reverse-channel.js");
const { addHostEntry } = await import("../src/domain/hosts/hosts-registry-writer.js");
const { loadHostRegistry } = await import("../src/domain/hosts/hosts-registry-reader.js");

let home = "";
const reg = () => join(home, "hosts.yaml");
const file = (id: string) => join(home, "secrets", `host-${id}.token`);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const attemptsFor = () => new ReverseAttempts(new ReverseChannelHub(), { home: () => home, registryPath: reg });
type Store = { store(a: unknown, token: string): void };
const store = (at: InstanceType<typeof ReverseAttempts>, a: unknown, token: string) => (at as unknown as Store).store(a, token);
/** A machine already paired over an attempt: its pairing-owned token file and marker, and its reverse entry. */
function paired(id: string, token: string) {
  mkdirSync(join(home, "secrets"), { recursive: true });
  writeFileSync(file(id), `${token}\n`, { mode: 0o600 });
  writeFileSync(`${file(id)}.paired`, `${sha(`${token}\n`)}\n`, { mode: 0o600 });
  expect(addHostEntry({ id, transport: "reverse", bearer_file: file(id) }, reg()).ok).toBe(true);
}
const leftovers = () => readdirSync(join(home, "secrets")).filter((f) => /\.(tmp|restore)$/.test(f));

beforeEach(() => { home = mkdtempSync(join(tmpdir(), "attempt-store-")); fail.rename = null; fail.write = null; });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe("an approved attempt's token file, marker and entry change together", () => {
  it("ids the registry reserves are refused when the attempt is made, not after the person approved", () => {
    const at = attemptsFor();
    for (const id of ["kernel", "host", "local"]) expect(() => at.create(id, "home"), id).toThrow(/reserved host id/);
    expect(() => at.create("office", "home")).not.toThrow();
  });

  it("a credential file pairing didn't write is never overwritten: refused at the attempt, and again if it appears while waiting", () => {
    mkdirSync(join(home, "secrets"), { recursive: true });
    writeFileSync(file("office"), "a person's own token\n");
    const at = attemptsFor();
    expect(() => at.create("office", "home")).toThrow(/credential file pairing didn't write already exists/);
    rmSync(file("office"));
    const a = at.create("office", "home");
    writeFileSync(file("office"), "a person's own token\n");   // appears while the person decides
    store(at, a, "machine-token");
    expect(a).toMatchObject({ status: "failed" });
    expect(readFileSync(file("office"), "utf8")).toBe("a person's own token\n");
    expect(existsSync(`${file("office")}.paired`)).toBe(false);
    const loaded = loadHostRegistry(reg()) as { ok: boolean; registry?: { reverseHosts?: unknown[] } };
    expect(loaded.ok ? (loaded.registry?.reverseHosts ?? []) : []).toEqual([]);
  });

  it("a pairing-owned file left with no entry (its entry removed by hand) is pairing's: a first pairing takes it over", () => {
    mkdirSync(join(home, "secrets"), { recursive: true });
    writeFileSync(file("office"), "old\n"); writeFileSync(`${file("office")}.paired`, `${sha("old\n")}\n`);
    const at = attemptsFor(), a = at.create("office", "home");
    store(at, a, "new-token");
    expect(a).toMatchObject({ status: "approved" });
    expect(readFileSync(file("office"), "utf8")).toBe("new-token\n");
  });

  it("re-pairing: a failed rename leaves the previous file as it was and no temporary file behind", () => {
    paired("office", "old-token");
    const at = attemptsFor(), a = at.create("office", "home");
    fail.rename = (to) => to === file("office");
    store(at, a, "new-token");
    expect(a).toMatchObject({ status: "failed" });
    expect((a as { why: string }).why).toMatch(/token file couldn't be written/);
    expect(readFileSync(file("office"), "utf8")).toBe("old-token\n");
    expect(leftovers()).toEqual([]);
  });

  it("re-pairing: a marker that can't be written puts the previous file and marker back; the previous grant still works", () => {
    paired("office", "old-token");
    const at = attemptsFor(), a = at.create("office", "home");
    fail.write = (p) => p.includes(".paired.") && p.endsWith(".tmp");
    store(at, a, "new-token");
    expect(a).toMatchObject({ status: "failed" });
    expect(readFileSync(file("office"), "utf8")).toBe("old-token\n");
    expect(readFileSync(`${file("office")}.paired`, "utf8").trim()).toBe(sha("old-token\n"));
    expect(leftovers()).toEqual([]);
  });

  it("a first pairing whose marker can't be written leaves no token file and no entry", () => {
    const at = attemptsFor(), a = at.create("office", "home");
    fail.write = (p) => p.includes(".paired.") && p.endsWith(".tmp");
    store(at, a, "new-token");
    expect(a).toMatchObject({ status: "failed" });
    expect(existsSync(file("office"))).toBe(false);
    expect(existsSync(`${file("office")}.paired`)).toBe(false);
  });

  it("re-pairing: a registry write that fails puts the previous file and marker back, so the entry and its grant still agree", () => {
    paired("office", "old-token");
    const at = attemptsFor(), a = at.create("office", "home");
    fail.rename = (to) => to === reg();
    store(at, a, "new-token");
    expect(a).toMatchObject({ status: "failed" });
    expect((a as { why: string }).why).toMatch(/failed to write host registry/);
    expect(readFileSync(file("office"), "utf8")).toBe("old-token\n");
    expect(readFileSync(`${file("office")}.paired`, "utf8").trim()).toBe(sha("old-token\n"));
  });

  it("re-pairing that works: the new file, a marker naming its bytes, and the entry pointing at it", () => {
    paired("office", "old-token");
    const at = attemptsFor(), a = at.create("office", "home");
    store(at, a, "new-token");
    expect(a).toMatchObject({ status: "approved" });
    expect(readFileSync(file("office"), "utf8")).toBe("new-token\n");
    expect(readFileSync(`${file("office")}.paired`, "utf8").trim()).toBe(sha("new-token\n"));
    expect(leftovers()).toEqual([]);
  });
});

describe("the machine's side: the home's word alone never links it", () => {
  async function fakeHome(onOpen: (send: (f: object) => void, close: () => void) => void) {
    const { Hono } = await import("hono");
    const { createNodeWebSocket } = await import("@hono/node-ws");
    const { serve } = await import("@hono/node-server");
    const app = new Hono();
    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
    app.get("/api/reverse-channel/attempt/:a", upgradeWebSocket(() => ({
      onOpen(_e, ws) { onOpen((f) => ws.send(JSON.stringify(f)), () => ws.close()); },
    })) as never);
    return new Promise<{ url: string; close: () => void }>((resolve) => {
      const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve({ url: `http://127.0.0.1:${info.port}`, close: () => server.close() }));
      injectWebSocket(server as never);
    });
  }

  it("a home that says approved with no pairing request approved on this machine gets 'failed', and no host id is recorded", async () => {
    const h = await fakeHome((send, close) => { send({ t: "attempt-done", status: "approved", hostId: "office" }); setTimeout(close, 50); });
    try {
      const events: string[] = [];
      const r = await runAttemptDial({ homeUrl: h.url, attempt: "A".repeat(22), localUrl: "http://127.0.0.1:9", onEvent: (e) => events.push(e) });
      expect(r).toEqual({ outcome: "failed" });
      expect(events.join("\n")).toMatch(/home said approved, but this machine didn't approve/);
    } finally { h.close(); }
  });

  it("a home that goes silent doesn't hold the machine in 'linking': the attempt ends as expired at its deadline", async () => {
    const h = await fakeHome(() => { /* never says anything, never closes */ });
    try {
      const t0 = Date.now();
      const r = await runAttemptDial({ homeUrl: h.url, attempt: "B".repeat(22), localUrl: "http://127.0.0.1:9", deadlineMs: 300 });
      expect(r.outcome).toBe("expired");
      expect(Date.now() - t0).toBeLessThan(5_000);
    } finally { h.close(); }
  });
});
