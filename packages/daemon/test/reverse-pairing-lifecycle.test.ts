import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { HomeDialer, LINK_ATTEMPT_UNSPENT, NO_OPERATOR_TOKEN_TO_LINK } from "../src/domain/hosts/home-dialer.js";
import { ReverseAttempts, type AttemptDialResult } from "../src/domain/hosts/reverse-attempt.js";
import { runReverseChannelDialer, type ReverseChannelHub } from "../src/domain/hosts/reverse-channel.js";
import { addHostEntry } from "../src/domain/hosts/hosts-registry-writer.js";
import { loadHostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { resolveBearer } from "../src/domain/hosts/remote-daemon-http.js";
import { hostsRoutes } from "../src/routes/hosts.js";
import type { HumanFragment, LoadResult } from "../src/domain/gateway/human-registry.js";

const person = { entityId: "ada", address: "ada@external", class: "human" } as HumanFragment;
const onePerson = (): LoadResult => ({ ok: true, entities: [person] });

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
    const app = new Hono(); app.route("/api/hosts", hostsRoutes({ bearerToken: "owner", homeDialer: d, humanRegistry: onePerson }));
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
    const app = new Hono(); app.route("/api/hosts", hostsRoutes({ bearerToken: "owner", homeDialer: d, humanRegistry: onePerson }));
    const r = await app.request("/api/hosts/dial-home", { method: "POST", headers: { authorization: "Bearer owner", "content-type": "application/json" }, body: JSON.stringify({ homeUrl: "https://home.example", attempt: "A".repeat(22) }) });
    expect(r.status).toBe(400); expect(JSON.stringify(await r.json())).toContain("without an operator token"); expect(dialed).toBe(false);
  });
});

// A link's setup is checked before it dials: a pair request this machine refuses at the dial uses up the home's one-use attempt, so
// a missing operator token or person is said first, all of it at once, and the attempt stays usable for the same command.
describe("a link's setup is checked before anything dials", () => {
  const ATTEMPT = "A".repeat(22);
  function machine(bearerToken: string | null, registry: () => LoadResult) {
    const dir = home(); const dials: string[] = [];
    const d = new HomeDialer({ home: () => dir, token: bearerToken, localUrl: () => "http://127.0.0.1:1",
      attemptDial: async (o) => { dials.push(o.attempt); return { outcome: "approved", hostId: "office" }; }, dial: vi.fn(async () => {}) });
    const app = new Hono(); app.route("/api/hosts", hostsRoutes({ bearerToken, homeDialer: d, humanRegistry: registry }));
    const link = () => app.request("/api/hosts/dial-home", { method: "POST", headers: { "content-type": "application/json", ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}) },
      body: JSON.stringify({ homeUrl: "https://home.example", attempt: ATTEMPT }) });
    const setup = async () => ((await (await app.request("/api/hosts/dial-home")).json()) as { setup: Record<string, unknown> }).setup;
    return { link, setup, dials };
  }
  const nobody = (): LoadResult => ({ ok: false, error: "no person", noHumans: true } as LoadResult);

  it("a default start with nobody registered: the token's whole fix and the person's, in one refusal, and nothing dials", async () => {
    const m = machine(null, nobody);
    expect(await m.setup()).toMatchObject({ operatorToken: "absent", tokenRemedy: NO_OPERATOR_TOKEN_TO_LINK, approver: { error: "pair_human_required" }, unspent: LINK_ATTEMPT_UNSPENT });
    const r = await m.link();
    expect(r.status).toBe(409);
    const j = await r.json() as { error: string; steps: string[]; message: string };
    expect(j.error).toBe("link_setup_needed");
    expect(j.steps).toHaveLength(2);
    expect(j.steps[0]).toBe(NO_OPERATOR_TOKEN_TO_LINK);
    expect(j.steps[1]).toContain("No person is registered on this machine");
    expect(j.steps[1]).toContain("Register one here: rig gateway human add");
    expect(j.steps[1]).not.toContain("target");
    expect(j.steps[1]).not.toContain("No approval row was created");
    expect(j.message).toContain(LINK_ATTEMPT_UNSPENT);
    expect(m.dials).toEqual([]);
  });

  it("the token's fix names both OpenRig's start and the terminal that links", () => {
    expect(NO_OPERATOR_TOKEN_TO_LINK).toContain("export OPENRIG_AUTH_BEARER_TOKEN=");
    expect(NO_OPERATOR_TOKEN_TO_LINK).toContain("rig daemon stop, then rig start");
    expect(NO_OPERATOR_TOKEN_TO_LINK).toContain("the terminal that links and approves needs the same one");
    expect(NO_OPERATOR_TOKEN_TO_LINK).toContain("systemd or launchd");
    // A service-started OpenRig takes its token from the service and restarts through it, never from a shell; that path comes
    // first. rig daemon startup on records the terminal's environment for whichever unit or agent this home has: no fixed name.
    expect(NO_OPERATOR_TOKEN_TO_LINK).toContain("run rig daemon startup on, which records this terminal's environment for the service and restarts OpenRig through it");
    expect(NO_OPERATOR_TOKEN_TO_LINK).toContain("give it the token through that service, not from a shell");
    expect(NO_OPERATOR_TOKEN_TO_LINK).not.toMatch(/openrig-daemon|local\.openrig\.daemon/);
    expect(NO_OPERATOR_TOKEN_TO_LINK.indexOf("rig daemon startup on")).toBeLessThan(NO_OPERATOR_TOKEN_TO_LINK.indexOf("rig daemon stop"));
  });

  const two = (): LoadResult => ({ ok: true, entities: [person, { ...person, entityId: "bo", address: "bo@external" }] });
  it("with a token and several people but no default: that fix alone, and nothing dials", async () => {
    vi.stubEnv("OPENRIG_HOME", home());   // no participants file: known to name no default
    const m = machine("local-operator", two);
    expect(await m.setup()).toMatchObject({ operatorToken: "configured", approver: { error: "pair_human_required" } });
    expect(await m.setup()).not.toHaveProperty("tokenRemedy");
    const r = await m.link();
    expect(r.status).toBe(409);
    const j = await r.json() as { steps: string[] };
    expect(j.steps).toEqual([expect.stringContaining("rig gateway default")]);
    expect(j.steps[0]).not.toContain("--human");   // dial-home has no --human; that's rig host pair's
    expect(m.dials).toEqual([]);
  });

  // Fail open: a read that fails is no evidence. It's said as unknown, and the link goes ahead; the pairing's own approval decides.
  const unknownCases: Array<[string, () => LoadResult, RegExp, (() => void)?]> = [
    ["the person registry can't be read", () => ({ ok: false, error: "registry projection HAND-EDITED or drifted" } as LoadResult), /HAND-EDITED or drifted/],
    ["reading the person registry throws", () => { throw new Error("EACCES: the projection can't be opened"); }, /EACCES/],
    ["several people and the file naming the default can't be read", two, /default can't be read/, () => {
      const dir = home(); mkdirSync(join(dir, "gateway"), { recursive: true });
      writeFileSync(join(dir, "gateway", "participants.yaml"), "version: [unclosed\n");
      vi.stubEnv("OPENRIG_HOME", dir);
    }],
  ];
  it.each(unknownCases)("%s: said as unknown, the status still reads, and the link dials", async (_name, registry, why, arrange) => {
    arrange?.();
    const m = machine("local-operator", registry);
    const setup = await m.setup();
    expect(setup).toMatchObject({ operatorToken: "configured", approver: null });
    expect(String(setup.approverUnknown)).toMatch(/couldn't be checked/);
    expect(String(setup.approverUnknown)).toMatch(why);
    const r = await m.link();
    expect(r.status).toBe(202);
    await vi.waitFor(() => expect(m.dials).toEqual([ATTEMPT]));
  });

  it("an unknown approver beside a missing token: only the token's step refuses", async () => {
    const m = machine(null, () => ({ ok: false, error: "registry unreadable" } as LoadResult));
    const r = await m.link();
    expect(r.status).toBe(409);
    expect(((await r.json()) as { steps: string[] }).steps).toEqual([NO_OPERATOR_TOKEN_TO_LINK]);
    expect(m.dials).toEqual([]);
  });

  it("the pair request itself answers as before when the approver can't be read", async () => {
    const dir = home(); mkdirSync(join(dir, "gateway"), { recursive: true });
    writeFileSync(join(dir, "gateway", "participants.yaml"), "version: [unclosed\n");
    vi.stubEnv("OPENRIG_HOME", dir);
    for (const [registry, error] of [[() => ({ ok: false, error: "registry unreadable" } as LoadResult), "pair_human_registry_unavailable"], [two, "pair_human_required"]] as const) {
      const app = new Hono(); app.route("/api/hosts", hostsRoutes({ bearerToken: "local-operator", humanRegistry: registry }));
      const r = await app.request("/api/hosts/pair-request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requester: "home" }) });
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: string }).error).toBe(error);
    }
  });

  it("with a token and a person, the link dials as before", async () => {
    const m = machine("local-operator", onePerson);
    expect(await m.setup()).toMatchObject({ operatorToken: "configured", approver: null });
    const r = await m.link();
    expect(r.status).toBe(202);
    await vi.waitFor(() => expect(m.dials).toEqual([ATTEMPT]));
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
