// The home's side of an approved attempt writes three things that must change together: the token file, its ownership marker, and the
// registry entry. Any step that fails puts the previous file and marker back (none, for a first pairing), so a failed attempt leaves the
// previous grant working and nothing half-written; a file at pairing's path that pairing didn't write is never overwritten; ids the
// registry reserves are refused before anyone is asked. And on the machine's side, the home's word alone never links it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";

// Failures are injected by path: the module under test imports node:fs, so it sees these wrappers.
// read: an unreadable file without chmod, which a privileged runner reads straight through.
const fail = { rename: null as null | ((to: string) => boolean), write: null as null | ((p: string) => boolean), read: null as null | ((p: string) => boolean),
  // partial: the write puts down half its bytes, then fails (EIO). beforeRename: runs just before a rename (a person's edit at that moment).
  partial: null as null | ((p: string) => boolean), beforeRename: null as null | ((to: string) => void) };
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    renameSync: (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => { fail.beforeRename?.(String(to)); if (fail.rename?.(String(to))) throw new Error("injected rename failure"); return real.renameSync(from, to); },
    writeFileSync: (p: import("node:fs").PathOrFileDescriptor, d: string | NodeJS.ArrayBufferView, o?: import("node:fs").WriteFileOptions) => {
      if (fail.write?.(String(p))) throw new Error("injected write failure");
      if (fail.partial?.(String(p))) { const b = Buffer.from(d as string); real.writeFileSync(p, b.subarray(0, Math.max(1, b.length >> 1)), o); throw Object.assign(new Error("injected short write"), { code: "EIO" }); }
      return real.writeFileSync(p, d, o);
    },
    readFileSync: (p: import("node:fs").PathOrFileDescriptor, ...rest: unknown[]) => { if (fail.read?.(String(p))) throw Object.assign(new Error("injected unreadable file"), { code: "EACCES" }); return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...rest); },
  };
});

const { ReverseAttempts, runAttemptDial } = await import("../src/domain/hosts/reverse-attempt.js");
const { ReverseChannelHub } = await import("../src/domain/hosts/reverse-channel.js");
const { addHostEntry } = await import("../src/domain/hosts/hosts-registry-writer.js");
const { loadHostRegistry } = await import("../src/domain/hosts/hosts-registry-reader.js");
const { pairedTokenFileOf, removePairedToken } = await import("../src/domain/hosts/paired-token.js");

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
/** Token files in the secrets folder (no markers, no temporaries). */
const tokenFiles = () => readdirSync(join(home, "secrets")).filter((f) => f.endsWith(".token")).sort();
/** The token file the machine's entry names now. */
function grant(id: string): string {
  const loaded = loadHostRegistry(reg()) as { ok: boolean; registry?: { reverseHosts?: Array<{ id: string; bearer_file?: string }> } };
  const e = loaded.ok ? (loaded.registry?.reverseHosts ?? []).find((h) => h.id === id) : undefined;
  if (!e?.bearer_file) throw new Error(`no entry for ${id}`);
  return e.bearer_file;
}

beforeEach(() => { home = mkdtempSync(join(tmpdir(), "attempt-store-")); fail.rename = null; fail.write = null; fail.read = null; fail.partial = null; fail.beforeRename = null; });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe("an approved attempt's token file, marker and entry change together", () => {
  it("ids the registry reserves are refused when the attempt is made, not after the person approved", () => {
    const at = attemptsFor();
    for (const id of ["kernel", "host", "local"]) expect(() => at.create(id, "home"), id).toThrow(/reserved host id/);
    expect(() => at.create("office", "home")).not.toThrow();
  });

  it("a credential file pairing didn't write, with no entry: the attempt isn't refused, and the grant goes beside it", () => {
    mkdirSync(join(home, "secrets"), { recursive: true });
    writeFileSync(file("office"), "a person's own token\n");
    const at = attemptsFor(), a = at.create("office", "home");
    store(at, a, "machine-token");
    expect(a).toMatchObject({ status: "approved" });
    expect(readFileSync(file("office"), "utf8")).toBe("a person's own token\n");
    expect(existsSync(`${file("office")}.paired`)).toBe(false);
    const g = grant("office");
    expect(g).toMatch(/host-office\+[0-9a-f]{8}\.token$/);
    expect(readFileSync(g, "utf8")).toBe("machine-token\n");
    expect(readFileSync(`${g}.paired`, "utf8").trim()).toBe(sha("machine-token\n"));
    expect(pairedTokenFileOf({ id: "office", bearer_file: g }, home)).toBe(g);
    expect(tokenFiles()).toEqual(["host-office.token", basename(g)].sort());
  });

  it("can't tell (the marker can't be read): treated as the person's, so the grant goes beside it and the file stays", () => {
    paired("office", "old-token");
    fail.read = (p) => p === `${file("office")}.paired`;   // unreadable for the attempt (any runner, root included)
    const at = attemptsFor(), a = at.create("office", "home");
    store(at, a, "new-token");
    fail.read = null;
    expect(a).toMatchObject({ status: "approved" });
    expect(readFileSync(file("office"), "utf8")).toBe("old-token\n");
    expect(readFileSync(grant("office"), "utf8")).toBe("new-token\n");
  });

  it("a person's file pairing can't even read, with no entry: the grant goes beside it without reading it", () => {
    mkdirSync(join(home, "secrets"), { recursive: true });
    writeFileSync(file("office"), "a person's own token\n", { mode: 0o600 });
    fail.read = (p) => p === file("office");
    const at = attemptsFor(), a = at.create("office", "home");
    store(at, a, "machine-token");
    fail.read = null;
    expect(a).toMatchObject({ status: "approved" });
    expect(readFileSync(grant("office"), "utf8")).toBe("machine-token\n");
    expect(readFileSync(file("office"), "utf8")).toBe("a person's own token\n");
  });

  it("a person's file that appears at pairing's path while a first pairing waits stays; the grant goes beside it", () => {
    const at = attemptsFor(), a = at.create("office", "home");
    mkdirSync(join(home, "secrets"), { recursive: true });
    writeFileSync(file("office"), "a person's own token\n");
    store(at, a, "machine-token");
    expect(a).toMatchObject({ status: "approved" });
    expect(readFileSync(file("office"), "utf8")).toBe("a person's own token\n");
    expect(readFileSync(grant("office"), "utf8")).toBe("machine-token\n");
  });

  it("re-pairing, before the attempt: a person replaced the paired file while the entry exists; re-pairing keeps their bytes", () => {
    paired("office", "old-token");
    writeFileSync(file("office"), "person-bytes\n");
    const at = attemptsFor(), a = at.create("office", "home");
    store(at, a, "new-token");
    expect(a).toMatchObject({ status: "approved" });
    expect(readFileSync(file("office"), "utf8")).toBe("person-bytes\n");
    expect(grant("office")).not.toBe(file("office"));
    expect(readFileSync(grant("office"), "utf8")).toBe("new-token\n");
    expect(leftovers()).toEqual([]);
  });

  it("re-pairing, while waiting: a person's file put in place of the paired one during the attempt stays", () => {
    paired("office", "old-token");
    const at = attemptsFor(), a = at.create("office", "home");
    writeFileSync(file("office"), "person-bytes\n");
    store(at, a, "new-token");
    expect(a).toMatchObject({ status: "approved" });
    expect(readFileSync(file("office"), "utf8")).toBe("person-bytes\n");
    expect(readFileSync(grant("office"), "utf8")).toBe("new-token\n");
  });

  it("a person's file arriving between the ownership check and the replace stays; the grant goes beside it", () => {
    paired("office", "old-token");
    const at = attemptsFor(), a = at.create("office", "home");
    let swapped = false;
    fail.write = (p) => {   // when the new grant's temporary file is written, a person puts their own file in place of pairing's
      if (!swapped && p.startsWith(`${file("office")}.`) && p.endsWith(".tmp") && !p.includes(".paired")) { swapped = true; writeFileSync(file("office"), "person-bytes\n"); }
      return false;
    };
    store(at, a, "new-token");
    expect(swapped).toBe(true);
    expect(a).toMatchObject({ status: "approved" });
    expect(readFileSync(file("office"), "utf8")).toBe("person-bytes\n");
    expect(readFileSync(grant("office"), "utf8")).toBe("new-token\n");
    expect(leftovers()).toEqual([]);
  });

  it("a person's file arriving at pairing's path just before a first pairing creates it stays; the grant goes beside it", () => {
    const at = attemptsFor(), a = at.create("office", "home");
    let raced = false;
    fail.write = (p) => {
      if (!raced && p === file("office")) { raced = true; writeFileSync(file("office"), "person-bytes\n"); }
      return false;
    };
    store(at, a, "new-token");
    expect(raced).toBe(true);
    expect(a).toMatchObject({ status: "approved" });
    expect(readFileSync(file("office"), "utf8")).toBe("person-bytes\n");
    expect(readFileSync(grant("office"), "utf8")).toBe("new-token\n");
  });

  it("re-pairing a machine whose grant was written beside: its own file is replaced again, and no second grant is left behind", () => {
    paired("office", "old-token");
    writeFileSync(file("office"), "person-bytes\n");
    const at = attemptsFor();
    const a = at.create("office", "home"); store(at, a, "second-token");
    const first = grant("office");
    const b = at.create("office", "home"); store(at, b, "third-token");
    expect(b).toMatchObject({ status: "approved" });
    expect(grant("office")).toBe(first);
    expect(readFileSync(first, "utf8")).toBe("third-token\n");
    expect(readFileSync(`${first}.paired`, "utf8").trim()).toBe(sha("third-token\n"));
    expect(tokenFiles()).toEqual(["host-office.token", basename(first)].sort());
    expect(readFileSync(file("office"), "utf8")).toBe("person-bytes\n");
  });

  it("Forget after a person's replacement: the grant pairing wrote beside goes; the person's file stays", () => {
    paired("office", "old-token");
    writeFileSync(file("office"), "person-bytes\n");
    const at = attemptsFor(), a = at.create("office", "home"); store(at, a, "new-token");
    const g = grant("office");
    // Forget's rule (routes/hosts.ts): the file pairing owns for this entry, removed with its marker; nothing at another name.
    expect(pairedTokenFileOf({ id: "office", bearer_file: file("office") }, home)).toBeNull();
    const owned = pairedTokenFileOf({ id: "office", bearer_file: g }, home);
    expect(owned).toBe(g);
    removePairedToken(owned!);
    expect([existsSync(g), existsSync(`${g}.paired`)]).toEqual([false, false]);
    expect(readFileSync(file("office"), "utf8")).toBe("person-bytes\n");
  });

  it("a grant written beside that fails its registry write leaves nothing: no beside file, no marker; the person's file stays", () => {
    paired("office", "old-token");
    writeFileSync(file("office"), "person-bytes\n");
    const at = attemptsFor(), a = at.create("office", "home");
    fail.rename = (to) => to === reg();
    store(at, a, "new-token");
    expect(a).toMatchObject({ status: "failed" });
    expect(tokenFiles()).toEqual(["host-office.token"]);
    // No marker for the beside grant either: only the person's file's own marker is in the folder.
    expect(readdirSync(join(home, "secrets")).filter((f) => f.endsWith(".paired"))).toEqual(["host-office.token.paired"]);
    expect(readFileSync(file("office"), "utf8")).toBe("person-bytes\n");
    expect(grant("office")).toBe(file("office"));   // the entry still names what it named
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

// An approved pairing again for a machine whose channel is still held: that channel was opened with the previous grant, and the home's
// requests for the host (its new grant included) would go down it until the machine dials in again. The replacement closes it.
describe("pairing again closes the channel the previous grant opened", () => {
  const wire = () => { const closed: Array<{ code?: number; reason?: string }> = [];
    return { closed, w: { readyState: 1, send: () => {}, close: (code?: number, reason?: string) => { closed.push({ code, reason }); } } }; };

  it("an approved re-pair closes the held channel, so nothing for this host goes down the previous connection", async () => {
    paired("office", "old-grant");
    const hub = new ReverseChannelHub(), held = wire();
    hub.attach("office", held.w);
    const at = new ReverseAttempts(hub, { home: () => home, registryPath: reg });
    const a = at.create("office", "home") as { status?: string };
    store(at, a, "new-grant");
    expect(a.status).toBe("approved");
    expect(readFileSync(grant("office"), "utf8")).toBe("new-grant\n");
    expect(held.closed).toEqual([{ code: 4000, reason: "replaced by a new pairing" }]);
    expect(hub.channelOf("office")).toBeUndefined();
    // Until the machine dials in with its new grant, a request for this host fails as unreachable; it is never sent down the old channel.
    await expect(hub.fetchVia(undefined)("http://reverse-channel.openrig.invalid/office/api/whoami")).rejects.toThrow(/no reverse channel connected/);
    // The machine's next dial is the only channel again.
    const next = wire(); hub.attach("office", next.w);
    expect(hub.channelOf("office")).toBeDefined(); expect(next.closed).toEqual([]);
    hub.detach("office");
  });

  it("a re-pair that fails leaves the held channel alone, with the previous grant still in place", () => {
    paired("office", "old-grant");
    const hub = new ReverseChannelHub(), held = wire();
    hub.attach("office", held.w);
    const at = new ReverseAttempts(hub, { home: () => home, registryPath: reg });
    const a = at.create("office", "home") as { status?: string };
    fail.rename = (to) => to === reg();
    store(at, a, "new-grant");
    expect(a.status).toBe("failed");
    expect(readFileSync(grant("office"), "utf8")).toBe("old-grant\n");
    expect(held.closed).toEqual([]); expect(hub.channelOf("office")).toBeDefined();
    hub.detach("office");
  });

  it("a first pairing has no channel to close and closes none", () => {
    const hub = new ReverseChannelHub(), other = wire();
    hub.attach("lab", other.w);
    const at = new ReverseAttempts(hub, { home: () => home, registryPath: reg });
    mkdirSync(join(home, "secrets"), { recursive: true });
    const a = at.create("office", "home") as { status?: string };
    store(at, a, "first-grant");
    expect(a.status).toBe("approved");
    expect(other.closed).toEqual([]); expect(hub.channelOf("lab")).toBeDefined();
    hub.detach("lab");
  });
});

// #4499's follow-ups: what a write that fails part-way leaves, a fresh beside file changed before it's registered, and a previous file
// pairing can't confirm as its own.
describe("pairing over an attempt: leftovers and late changes", () => {
  it("a first write that fails part-way removes only its own partial file; an existing file (EEXIST) is a different case and stays", () => {
    mkdirSync(join(home, "secrets"), { recursive: true });
    const at = attemptsFor(), a = at.create("office", "home");
    fail.partial = (p) => p === file("office");
    store(at, a, "machine-token");
    fail.partial = null;
    expect(a).toMatchObject({ status: "failed" });
    expect(existsSync(file("office"))).toBe(false);
    expect(readdirSync(join(home, "secrets"))).toEqual([]);
  });

  it("a fresh file beside, changed before it's registered: not registered and not removed; the attempt fails and changes nothing else", () => {
    mkdirSync(join(home, "secrets"), { recursive: true });
    writeFileSync(file("office"), "a person's own token\n", { mode: 0o600 });
    // Each beside file is edited just as its marker lands, so no beside grant ever holds this attempt's bytes when it's checked.
    fail.beforeRename = (to) => { if (/host-office\+[0-9a-f]{8}\.token\.paired$/.test(to)) writeFileSync(to.replace(/\.paired$/, ""), "edited meanwhile\n"); };
    const at = attemptsFor(), a = at.create("office", "home") as { status?: string; why?: string };
    store(at, a, "machine-token");
    fail.beforeRename = null;
    expect(a.status).toBe("failed");
    expect(a.why).toMatch(/changed while it was being written/);
    expect(readFileSync(file("office"), "utf8")).toBe("a person's own token\n");
    expect(loadHostRegistry(reg()).ok ? (loadHostRegistry(reg()) as { registry: { reverseHosts?: unknown[] } }).registry.reverseHosts ?? [] : []).toEqual([]);
    for (const f of tokenFiles().filter((f) => f !== "host-office.token")) expect(readFileSync(join(home, "secrets", f), "utf8")).toBe("edited meanwhile\n");
  });

  it("a previous file pairing can't confirm as its own is never deleted; the attempt's note names it", () => {
    paired("office", "old-token");
    fail.read = (p) => p === `${file("office")}.paired`;
    const at = attemptsFor(), a = at.create("office", "home") as { status?: string; events: Array<{ what: string }> };
    store(at, a, "new-token");
    fail.read = null;
    expect(a.status).toBe("approved");
    expect(readFileSync(file("office"), "utf8")).toBe("old-token\n");
    expect(grant("office")).not.toBe(file("office"));
    expect(a.events.map((e) => e.what).join("\n")).toContain(`the previous token file ${file("office")} couldn't be confirmed as pairing's, so it stays as it is`);
  });
});
