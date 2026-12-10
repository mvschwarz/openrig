import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { HomeDialer } from "../src/domain/hosts/home-dialer.js";
import { ReverseAttempts, type AttemptDialResult } from "../src/domain/hosts/reverse-attempt.js";
import { runReverseChannelDialer, type ReverseChannelHub } from "../src/domain/hosts/reverse-channel.js";
import { addHostEntry } from "../src/domain/hosts/hosts-registry-writer.js";
import { loadHostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { resolveBearer } from "../src/domain/hosts/remote-daemon-http.js";
import { hostsRoutes } from "../src/routes/hosts.js";

const homes: string[] = [];
const home = () => { const d = mkdtempSync(join(tmpdir(), "reverse-lifecycle-")); homes.push(d); return d; };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const fakeHub = (fetcher: typeof fetch) => ({ fetchVia: () => fetcher, channelOf: () => ({ emit: vi.fn() }), detach: vi.fn() }) as unknown as ReverseChannelHub;
const approved = (async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify(init?.method === "POST"
  ? { pairId: "00000000-0000-4000-8000-000000000001", code: "123456" }
  : { status: "approved", token: "new-pairing-grant" }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("reverse pairing lifecycle boundaries", () => {
  async function rePair(kind: "new" | "env" | "file") {
    const dir = home(), registry = join(dir, "hosts.yaml");
    if (kind === "env") {
      vi.stubEnv("REVERSE_TEST_PREVIOUS", "previous-grant");
      expect(addHostEntry({ id: "mini", transport: "reverse", bearer_env: "REVERSE_TEST_PREVIOUS" }, registry).ok).toBe(true);
    }
    if (kind === "file") {
      const file = join(dir, "manual.token"); writeFileSync(file, "previous-grant\n");
      expect(addHostEntry({ id: "mini", transport: "reverse", bearer_file: file }, registry).ok).toBe(true);
    }
    const attempts = new ReverseAttempts(fakeHub(approved), { home: () => dir, registryPath: () => registry, pollMs: 0 });
    const a = attempts.create("mini", "home"); await attempts.run(a); expect(a.status).toBe("approved");
    const loaded = loadHostRegistry(registry); expect(loaded.ok).toBe(true); if (!loaded.ok) throw Error("fixture registry");
    const entry = loaded.registry.reverseHosts![0]!;
    const selected = resolveBearer({ ...entry, transport: "http", url: "http://reverse-channel.openrig.invalid/mini" }, {});
    expect(selected).toEqual({ ok: true, token: "new-pairing-grant" });
    if (kind === "file") expect(readFileSync(join(dir, "manual.token"), "utf8")).toBe("previous-grant\n");
  }
  it("a first pairing selects the approved grant", () => rePair("new"));
  it("re-pairing replaces an earlier environment pointer with the approved grant", () => rePair("env"));
  it("re-pairing replaces a manual file pointer without changing that file", () => rePair("file"));

  it("an unused attempt reports expiry after its advertised lifetime", () => {
    let now = 0; const attempts = new ReverseAttempts(fakeHub(approved), { home, registryPath: () => join(home(), "hosts.yaml"), now: () => now });
    const a = attempts.create("mini", "home"); now = 600_001;
    expect(attempts.get(a.id)?.status).toBe("expired"); expect(attempts.claim(a.id)).toBeNull();
  });
  it("the initial unanswered pairing request also ends at the attempt lifetime", async () => {
    vi.useFakeTimers(); const dir = home();
    const fetcher = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    })) as unknown as typeof fetch;
    const attempts = new ReverseAttempts(fakeHub(fetcher), { home: () => dir, registryPath: () => join(dir, "hosts.yaml") });
    const a = attempts.create("mini", "home"); let ended = false; const task = attempts.run(a).then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(600_001); expect(ended).toBe(true); expect(a.status).toBe("expired"); await task;
  });
  it("removing a link while approval is pending cannot recreate it later", async () => {
    const dir = home(), result = deferred<AttemptDialResult>(), dial = vi.fn(async () => {});
    const d = new HomeDialer({ home: () => dir, token: "local-test-operator", localUrl: () => "http://127.0.0.1:1", dial, attemptDial: () => result.promise });
    const linking = d.link("http://home.invalid", "A".repeat(22)); d.remove(); result.resolve({ outcome: "approved", hostId: "mini" }); await linking;
    expect(d.config()).toBeNull(); expect(d.status()).toMatchObject({ state: "off", lastLink: { outcome: "closed" } }); expect(dial).not.toHaveBeenCalled();
  });
  it("a failed-channel refusal read cannot restore a stopped dialer's state", async () => {
    class ClosedSocket {
      static OPEN = 1; readyState = 0; bufferedAmount = 0;
      onerror: (() => void) | null = null; onclose: (() => void) | null = null;
      constructor() { queueMicrotask(() => this.onerror?.()); }
      close() { this.onclose?.(); } send() {}
    }
    vi.stubGlobal("WebSocket", ClosedSocket); const dir = home(), response = deferred<Response>(); let started = false, finished: Promise<void> | undefined;
    writeFileSync(join(dir, "dial-home.json"), JSON.stringify({ homeUrl: "http://home.invalid", hostId: "mini", pairedAt: "now" }));
    const d = new HomeDialer({ home: () => dir, token: "local-test-operator", localUrl: () => "http://127.0.0.1:1",
      dial: opts => { finished = runReverseChannelDialer({ ...opts, fetchImpl: (() => { started = true; return response.promise; }) as typeof fetch }); return finished; } });
    d.start(); await vi.waitFor(() => expect(started).toBe(true)); d.stop(); response.resolve(new Response(null, { status: 401 })); await finished;
    expect(d.status().state).toBe("off");
  });
  it("invalid link input is reported by the HTTP route rather than accepted silently", async () => {
    const dir = home(); const d = new HomeDialer({ home: () => dir, token: "local-test-operator", localUrl: () => "http://127.0.0.1:1" });
    const app = new Hono(); app.route("/api/hosts", hostsRoutes({ bearerToken: "owner", homeDialer: d }));
    const r = await app.request("/api/hosts/dial-home", { method: "POST", headers: { authorization: "Bearer owner", "content-type": "application/json" }, body: JSON.stringify({ homeUrl: "invalid", attempt: "bad" }) });
    expect(r.status).toBe(400); expect((await r.json()).error).toBe("bad_link");
  });
  it("a machine's id can't take the prefix link attempts use in the hub", () => {
    const dir = home(); const attempts = new ReverseAttempts(fakeHub(approved), { home: () => dir, registryPath: () => join(dir, "hosts.yaml") });
    expect(() => attempts.create("attempt-abcdefghijklmnopqrstuv", "home")).toThrow(/kept for link attempts/);
    expect(attempts.create("office", "home").hostId).toBe("office");
  });
  it("a daemon without an operator token is told so before anything dials", async () => {
    const dir = home(); let dialed = false;
    const d = new HomeDialer({ home: () => dir, token: null, localUrl: () => "http://127.0.0.1:1", attemptDial: async () => { dialed = true; return { outcome: "approved" }; } });
    const app = new Hono(); app.route("/api/hosts", hostsRoutes({ bearerToken: "owner", homeDialer: d }));
    const r = await app.request("/api/hosts/dial-home", { method: "POST", headers: { authorization: "Bearer owner", "content-type": "application/json" }, body: JSON.stringify({ homeUrl: "https://home.example", attempt: "A".repeat(22) }) });
    expect(r.status).toBe(400); expect(JSON.stringify(await r.json())).toContain("without an operator token"); expect(dialed).toBe(false);
  });
});

describe("pairing ownership follows actual files", () => {
  it("a newly approved reverse pairing is removed by Forget, its own token included", async () => {
    const dir = home(); vi.stubEnv("OPENRIG_HOME", dir);
    const registry = join(dir, "hosts.yaml");
    const attempts = new ReverseAttempts(fakeHub(approved), { home: () => dir, registryPath: () => registry, pollMs: 0 });
    const a = attempts.create("mini", "home"); await attempts.run(a); expect(a.status).toBe("approved");
    const token = join(dir, "secrets", "host-mini.token");
    expect(readFileSync(token, "utf8")).toBe("new-pairing-grant\n");
    const app = new Hono(); app.route("/api/hosts", hostsRoutes({ bearerToken: null }));
    const result = await app.request("/api/hosts/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "mini" }) });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ ok: true, tokenFileRemoved: true });
    expect(existsSync(token)).toBe(false);
    expect(existsSync(`${token}.paired`)).toBe(false);
  });

  it("a reverse pairing's file a person replaced stays on Forget", async () => {
    const dir = home(); vi.stubEnv("OPENRIG_HOME", dir);
    const registry = join(dir, "hosts.yaml");
    const attempts = new ReverseAttempts(fakeHub(approved), { home: () => dir, registryPath: () => registry, pollMs: 0 });
    const a = attempts.create("mini", "home"); await attempts.run(a); expect(a.status).toBe("approved");
    const token = join(dir, "secrets", "host-mini.token");
    renameSync(token, `${token}.aside`); writeFileSync(token, "a person's own file\n", { mode: 0o600, flag: "wx" });
    const app = new Hono(); app.route("/api/hosts", hostsRoutes({ bearerToken: null }));
    const result = await app.request("/api/hosts/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "mini" }) });
    expect(result.status).toBe(200);
    expect(await result.json()).not.toHaveProperty("tokenFileRemoved");
    expect(readFileSync(token, "utf8")).toBe("a person's own file\n");
  });
});
