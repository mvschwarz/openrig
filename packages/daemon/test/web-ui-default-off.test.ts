// ui.enabled controls pages, assets and SPA routes. Terminal API WebSockets remain available with the same
// authentication and browser boundary when the UI is off. The classic UI is served at /classic/ to this computer only;
// the daemon root sends this computer to Studio, and serves another computer no page.
import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { createFullTestDb, createTestApp, mockTmuxAdapter, unavailableCmuxAdapter } from "./helpers/test-app.js";
import { createApp, createAppWithWebSocket, classicUiLocalOnlyMessage, WEB_UI_NOT_SERVED_HERE_MESSAGE, WEB_UI_OFF_MESSAGE,
  type AppDeps } from "../src/server.js";
import { serveWatch } from "../src/domain/studio-origins.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";

const UI_INDEX_HTML = "<!doctype html><html><head><title>OpenRig UI</title></head><body><div id=\"root\"></div></body></html>";
const TOKEN = "web-ui-off-token";
const TOKEN_SCRIPT = `window.localStorage.setItem("openrig.terminalBearerToken",${JSON.stringify(TOKEN)})`;
// The request's TCP peer as the Node server hands it over: this computer, or another one. In-process requests have none.
const peer = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress, localPort: 7433 } } });
const LOCAL = peer("127.0.0.1");
const REMOTE = peer("192.0.2.10");

function tempUiDist(): string {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-ui-off-"));
  fs.mkdirSync(nodePath.join(dir, "assets"));
  fs.writeFileSync(nodePath.join(dir, "index.html"), UI_INDEX_HTML, "utf-8");
  fs.writeFileSync(nodePath.join(dir, "assets", "app.js"), "console.log('rig');", "utf-8");
  return dir;
}

function appDeps(db: ReturnType<typeof createFullTestDb>, uiDistDir: string, extra: Partial<AppDeps>): AppDeps {
  const s = createTestApp(db) as unknown as Record<string, unknown>;
  return {
    rigRepo: s.rigRepo, sessionRegistry: s.sessionRegistry, eventBus: s.eventBus, nodeLauncher: s.nodeLauncher,
    tmuxAdapter: s.tmuxAdapter ?? mockTmuxAdapter(), cmuxAdapter: s.cmuxAdapter ?? unavailableCmuxAdapter(),
    snapshotCapture: s.snapshotCapture, snapshotRepo: s.snapshotRepo, restoreOrchestrator: s.restoreOrchestrator,
    rigSpecExporter: s.rigSpecExporter, rigSpecPreflight: s.rigSpecPreflight, rigInstantiator: s.rigInstantiator,
    packageRepo: s.packageRepo, installRepo: s.installRepo, installEngine: s.installEngine, installVerifier: s.installVerifier,
    bootstrapOrchestrator: s.bootstrapOrchestrator, bootstrapRepo: s.bootstrapRepo, discoveryCoordinator: s.discoveryCoordinator,
    discoveryRepo: s.discoveryRepo, claimService: s.claimService, psProjectionService: s.psProjectionService, upRouter: s.upRouter,
    teardownOrchestrator: s.teardownOrchestrator, podInstantiator: s.podInstantiator, podBundleSourceResolver: s.podBundleSourceResolver,
    uiDistDir,
    ...extra,
  } as AppDeps;
}

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture(extra: Partial<AppDeps>) {
  const db = createFullTestDb();
  const dir = tempUiDist();
  cleanups.push(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return appDeps(db, dir, extra);
}

async function listen(deps: AppDeps): Promise<number> {
  const { app, injectWebSocket } = createAppWithWebSocket(deps);
  let server: ServerType | undefined;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  });
  injectWebSocket(server);
  cleanups.push(() => server?.close());
  return port;
}

function request(port: number, path: string, headers: Record<string, string> = {}):
  Promise<{ status: number; body: string; upgraded: boolean; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method: "GET", headers });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, upgraded: false, headers: res.headers }));
    });
    req.on("upgrade", (res, socket) => { socket.destroy(); resolve({ status: 101, body: "", upgraded: true, headers: res.headers }); });
    req.on("error", reject);
    req.end();
  });
}

// Non-browser upgrade shape (no Origin), so 404 vs not-404 isolates route registration.
const UPGRADE = {
  Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13",
  "Sec-WebSocket-Key": Buffer.from("web-ui-off-key16").toString("base64"),
};

describe("web UI default off (ui.enabled)", () => {
  it("uses the owner's bearer for extension recovery and reads the live lifecycle hook", async () => {
    const deps = fixture({ webUiEnabled: true, missionControlBearerToken: TOKEN });
    const app = createApp(deps);
    let calls = 0;
    deps.disableStudioExtension = async (kind, id) => {
      expect({ kind, id }).toEqual({ kind: "app", id: "files" }); calls++;
      return { archived: "/fixture/disabled/files", ready: true, url: "http://127.0.0.1:9440" };
    };
    const url = "http://127.0.0.1/api/studio/extensions/app/files/disable";
    expect((await app.request(url, { method: "POST" })).status).toBe(401);
    const response = await app.request(url, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ready: true, archived: "/fixture/disabled/files" });
    expect(calls).toBe(1);
  });

  // An agent's app request (rig studio drive|focus|annotate): behind the owner's bearer, as the seat its transport header names, carried
  // to Studio's agent-write path with the key Studio was given, and Studio's answer handed back as it came.
  // Gated as a seat's queue writes are: an agent's seat never holds the operator bearer (the daemon strips it from the seats' environment),
  // so the seat its transport header names is the caller, on a daemon with an operator token too.
  it("carries an agent's drive, focus and annotations to Studio with the daemon's key and the seat, with no operator bearer", async () => {
    const seen: Array<{ method?: string; url?: string; key?: string | string[]; seat?: string | string[]; body: string }> = [];
    const studio = http.createServer((req, res) => {
      let body = ""; req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => { seen.push({ method: req.method, url: req.url, key: req.headers["x-openrig-daemon-key"], seat: req.headers["x-openrig-session"], body });
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, gen: 3 })); });
    });
    const port = await new Promise<number>((r) => studio.listen(0, "127.0.0.1", () => r((studio.address() as { port: number }).port)));
    cleanups.push(() => studio.close());
    const deps = fixture({ webUiEnabled: true, missionControlBearerToken: TOKEN, studioDaemonKey: "k-daemon",
      studioEntry: { state: "ready", url: "http://studio.example", upstream: `http://127.0.0.1:${port}` } });
    const app = createApp(deps);
    const auth = { Authorization: `Bearer ${TOKEN}`, "X-OpenRig-Session": "dev-impl@team", "content-type": "application/json" };
    const drive = "http://127.0.0.1/api/studio/apps/quickstart/drive";
    // This daemon has an operator token, and the seat sends none: its request reaches Studio, as its queue writes do.
    const seatOnly = await app.request(drive, { method: "POST", headers: { "X-OpenRig-Session": "dev-impl@team", "content-type": "application/json" }, body: "{}" });
    expect(seatOnly.status).toBe(200);
    seen.length = 0;
    const r = await app.request(drive, { method: "POST", headers: auth, body: JSON.stringify({ open: { team: "cafe" } }) });
    expect([r.status, await r.json()]).toEqual([200, { ok: true, gen: 3 }]);
    expect(seen).toEqual([{ method: "POST", url: "/api/studio/agent-write/quickstart/drive", key: "k-daemon", seat: "dev-impl@team", body: '{"open":{"team":"cafe"}}' }]);
    await app.request("http://127.0.0.1/api/studio/apps/quickstart/focus?since=2", { headers: auth });
    expect(seen.at(-1)).toMatchObject({ method: "GET", url: "/api/studio/agent-write/quickstart/focus?since=2", body: "" });
    // No seat: asked for, never sent as anyone. Not a contract verb, or not an app id: refused here.
    const noSeat = await app.request(drive, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: "{}" });
    expect([noSeat.status, (await noSeat.json()).error]).toEqual([400, "actor_required"]);
    expect((await app.request("http://127.0.0.1/api/studio/apps/quickstart/delete", { method: "POST", headers: auth, body: "{}" })).status).toBe(400);
    expect((await app.request("http://127.0.0.1/api/studio/apps/..%2Fx/drive", { method: "POST", headers: auth, body: "{}" })).status).toBe(400);
    expect(seen).toHaveLength(2);
    // open (rig studio open): the same way in, POST only; Studio mints the agent's link.
    // Only from a client on this machine (a loopback peer, no forwarding header): never for another address, or a relayed request.
    const local = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
    await app.request("http://127.0.0.1/api/studio/apps/quickstart/open", { method: "POST", headers: auth, body: "{}" }, local);
    expect(seen.at(-1)).toMatchObject({ method: "POST", url: "/api/studio/agent-write/quickstart/open", key: "k-daemon", seat: "dev-impl@team" });
    expect((await app.request("http://127.0.0.1/api/studio/apps/quickstart/open", { headers: auth }, local)).status).toBe(400);
    expect(seen).toHaveLength(3);
    const remote = { incoming: { socket: { remoteAddress: "203.0.113.9" } } };
    expect((await app.request("http://127.0.0.1/api/studio/apps/quickstart/open", { method: "POST", headers: auth, body: "{}" }, remote)).status).toBe(403);
    expect((await app.request("http://127.0.0.1/api/studio/apps/quickstart/open", { method: "POST", headers: { ...auth, "x-forwarded-for": "203.0.113.9" }, body: "{}" }, local)).status).toBe(403);
    expect(seen).toHaveLength(3);
    seen.length = 2;
    // A browser page never acts as an agent here, even one at this daemon's own address: an Origin, or the fetch-site header every
    // browser request carries (a same-origin GET included), is refused before anything reaches Studio.
    // The daemon's own address (Host and Origin agree, the web UI on): the browser boundary lets that page through, so the route refuses it.
    const browser = await app.request(drive, { method: "POST", headers: { ...auth, Host: "127.0.0.1", Origin: "http://127.0.0.1" }, body: "{}" });
    expect([browser.status, (await browser.json()).why]).toEqual([403, "Run rig studio from an agent's seat: a browser page can't act as an agent."]);
    const sameSite = await app.request("http://127.0.0.1/api/studio/apps/quickstart/focus", { headers: { ...auth, "Sec-Fetch-Site": "same-origin" } });
    expect([sameSite.status, (await sameSite.json()).why]).toEqual([403, "Run rig studio from an agent's seat: a browser page can't act as an agent."]);
    expect(seen).toHaveLength(2);
    // Studio not running: said so.
    deps.studioEntry = { state: "starting" };
    expect((await app.request(drive, { method: "POST", headers: auth, body: "{}" })).status).toBe(503);
  });

  it("never follows a redirect from Studio: a door's sign-in elsewhere never receives OpenRig's key or the seat", async () => {
    const elsewhere: Array<{ key?: string | string[]; seat?: string | string[] }> = [];
    const signin = http.createServer((req, res) => { elsewhere.push({ key: req.headers["x-openrig-daemon-key"], seat: req.headers["x-openrig-session"] }); res.writeHead(200); res.end("{}"); });
    const signinPort = await new Promise<number>((r) => signin.listen(0, "127.0.0.1", () => r((signin.address() as { port: number }).port)));
    cleanups.push(() => signin.close());
    // Studio behind a door that answers with a redirect to its sign-in, on another origin.
    const studio = http.createServer((_req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${signinPort}/signin` }); res.end(); });
    const port = await new Promise<number>((r) => studio.listen(0, "127.0.0.1", () => r((studio.address() as { port: number }).port)));
    cleanups.push(() => studio.close());
    const app = createApp(fixture({ webUiEnabled: true, missionControlBearerToken: TOKEN, studioDaemonKey: "k-daemon",
      studioEntry: { state: "ready", url: "http://studio.example", upstream: `http://127.0.0.1:${port}` } }));
    const r = await app.request("http://127.0.0.1/api/studio/apps/quickstart/drive", { method: "POST", headers: { "X-OpenRig-Session": "dev-impl@team", "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(502);
    expect(((await r.json()) as { why: string }).why).toMatch(/sent the agent's request elsewhere/);
    expect(elsewhere).toEqual([]);
  });

  it("rig studio's route refuses a runtime switch's retired or not-yet-committed occupant, as the seat's queue writes do", async () => {
    let reached = 0;
    const studio = http.createServer((req, res) => {
      req.resume(); req.on("end", () => { reached++; res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}'); });
    });
    const port = await new Promise<number>((r) => studio.listen(0, "127.0.0.1", () => r((studio.address() as { port: number }).port)));
    cleanups.push(() => studio.close());
    const deps = fixture({ webUiEnabled: true, studioDaemonKey: "k-daemon",
      studioEntry: { state: "ready", url: "http://studio.example", upstream: `http://127.0.0.1:${port}` } });
    const app = createApp(deps);
    const rigRepo = deps.rigRepo;
    const rig = rigRepo.createRig("team");
    const moved = rigRepo.addNode(rig.id, "impl", { runtime: "claude-code" });
    const staging = rigRepo.addNode(rig.id, "qa", { runtime: "claude-code" });
    const insert = rigRepo.db.prepare(`INSERT INTO seat_runtime_switches (id, node_id, canonical_session, staging_session, predecessor_pane,
      successor_pane, predecessor_generation, successor_generation, from_runtime, to_runtime, phase, reason, plan_json, deadline_at, committed_at)
      VALUES (?, ?, ?, ?, '%0', '%5', ?, ?, 'claude-code', 'codex', ?, 'limit', '{}', '2026-11-08T09:00:00Z', ?)`);
    insert.run("sw-done", moved.id, "dev-impl@team", "openrig-switch-done", "g-old", "g-new", "committed", "2026-11-08T08:00:00Z");
    insert.run("sw-open", staging.id, "dev-qa@team", "openrig-switch-open", "g-qa", "g-staged", "preparing", null);
    const drive = (seat: string, generation?: string) => app.request("http://127.0.0.1/api/studio/apps/quickstart/drive", { method: "POST",
      headers: { "X-OpenRig-Session": seat, "content-type": "application/json", ...(generation ? { "X-OpenRig-Occupant-Generation": generation } : {}) },
      body: "{}" });
    // rig studio prints `why`: the refusal's own instruction reaches the agent, not only its code.
    const retired = await drive("dev-impl@team", "g-old"), r = await retired.json();
    expect([retired.status, r.error]).toEqual([409, "occupant_retired_by_switch"]);
    expect(r.why).toMatch(/so this process no longer acts as the seat\. Nothing was changed\.$/);
    const staged = await drive("dev-qa@team", "g-staged"), s = await staged.json();
    expect([staged.status, s.error]).toEqual([409, "switch_not_committed"]);
    expect(s.why).toMatch(/confirm it with: rig seat set-runtime dev-qa@team --confirm sw-open/);
    expect(reached).toBe(0);
    // The seat's current occupant, the predecessor still holding a seat mid-switch, and a request without a generation go on as before.
    expect((await drive("dev-impl@team", "g-new")).status).toBe(200);
    expect((await drive("dev-qa@team", "g-qa")).status).toBe(200);
    expect((await drive("dev-impl@team")).status).toBe(200);
    expect(reached).toBe(3);
    // A switch that commits while the request's body is still arriving is seen: the check runs after the read, next to the forward.
    const lead = rigRepo.addNode(rig.id, "lead", { runtime: "claude-code" });
    const body = new ReadableStream({
      start(ctl) { ctl.enqueue(new TextEncoder().encode('{"say":')); },
      pull(ctl) {
        insert.run("sw-late", lead.id, "dev-lead@team", "openrig-switch-late", "g-lead", "g-lead-new", "committed", "2026-11-08T08:30:00Z");
        ctl.enqueue(new TextEncoder().encode('"hi"}')); ctl.close();
      },
    });
    const late = await app.request("http://127.0.0.1/api/studio/apps/quickstart/drive", { method: "POST", body, duplex: "half",
      headers: { "X-OpenRig-Session": "dev-lead@team", "X-OpenRig-Occupant-Generation": "g-lead", "content-type": "application/json" } } as RequestInit);
    expect([late.status, (await late.json()).error]).toEqual([409, "occupant_retired_by_switch"]);
    expect(reached).toBe(3);
  });

  it("rig studio's route reads an agent's request only up to Studio's own limit (256 KiB): larger is refused before it reaches Studio", async () => {
    const sizes: number[] = [];
    const studio = http.createServer((req, res) => {
      let n = 0; req.on("data", (c: Buffer) => { n += c.length; });
      req.on("end", () => { sizes.push(n); res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}'); });
    });
    const port = await new Promise<number>((r) => studio.listen(0, "127.0.0.1", () => r((studio.address() as { port: number }).port)));
    cleanups.push(() => studio.close());
    const app = createApp(fixture({ webUiEnabled: true, studioDaemonKey: "k-daemon",
      studioEntry: { state: "ready", url: "http://studio.example", upstream: `http://127.0.0.1:${port}` } }));
    const post = (body: string) => app.request("http://127.0.0.1/api/studio/apps/quickstart/annotations", { method: "POST", body,
      headers: { "X-OpenRig-Session": "dev-impl@team", "content-type": "application/json" } });
    const atLimit = `{"note":"${"x".repeat(256 * 1024 - 11)}"}`;
    expect(Buffer.byteLength(atLimit)).toBe(256 * 1024);
    expect((await post(atLimit)).status).toBe(200);
    const over = await post(`${atLimit} `);
    expect([over.status, (await over.json()).why]).toEqual([413, "That's too large for an app's request (over 256 KB). Nothing was sent."]);
    expect(sizes).toEqual([256 * 1024]);
  });

  it("does not pass an extension path or unknown family to lifecycle recovery", async () => {
    const deps = fixture({ webUiEnabled: true }); const app = createApp(deps);
    let calls = 0; deps.disableStudioExtension = async () => { calls++; return { archived: "unused", ready: true }; };
    for (const tail of ["app/..%2Fowner-data", "app/bad%5Cpath", "elsewhere/files"]) {
      const response = await app.request(`http://127.0.0.1/api/studio/extensions/${tail}/disable`, { method: "POST" });
      expect(response.status).toBe(400);
    }
    expect(calls).toBe(0);
  });

  it("reports an unconfigured Studio and a missing extension without claiming recovery", async () => {
    const deps = fixture({ webUiEnabled: true }); const app = createApp(deps);
    const url = "http://127.0.0.1/api/studio/extensions/provider/example/disable";
    expect((await app.request(url, { method: "POST" })).status).toBe(503);
    deps.disableStudioExtension = async () => {
      throw Object.assign(new Error("ENOENT: no such file or directory, lstat '/fixture/studio/extensions/providers/example'"), { code: "ENOENT" });
    };
    const missing = await app.request(url, { method: "POST" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "studio_extension_recovery_failed", message: 'This Studio has no provider extension named "example".' });
  });

  it("adds an app with the owner's token, passing only absolute folders, and answers the Studio's report", async () => {
    const deps = fixture({ webUiEnabled: true, missionControlBearerToken: TOKEN }); const app = createApp(deps);
    const seen: Array<{ source: string; provider?: string }> = [];
    deps.installStudioApp = async (source, opts) => { seen.push({ source, ...opts }); return { id: "releases", name: "Releases", state: "active", output: "" }; };
    const url = "http://127.0.0.1/api/studio/apps/install";
    const post = (body: unknown, auth = true) => app.request(url, { method: "POST",
      headers: { "content-type": "application/json", ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}) }, body: JSON.stringify(body) });
    expect((await post({ source: "/apps/releases" }, false)).status).toBe(401);
    for (const body of [{}, { source: "apps/releases" }, { source: "/apps/a\0b" }, { source: "/apps/releases", provider: "provider" }]) {
      const refused = await post(body);
      expect(refused.status).toBe(400);
      expect((await refused.json()).error).toBe("invalid_app_source");
    }
    expect(seen).toEqual([]);
    const added = await post({ source: "/apps/releases", provider: "/apps/releases-provider" });
    expect(added.status).toBe(200);
    expect(await added.json()).toEqual({ id: "releases", name: "Releases", state: "active", output: "" });
    expect(seen).toEqual([{ source: "/apps/releases", provider: "/apps/releases-provider" }]);
    expect((await post({ source: "/apps/releases", replace: true })).status).toBe(200);
    expect((await post({ source: "/apps/releases", replace: "yes" })).status).toBe(200);
    expect(seen.slice(1)).toEqual([{ source: "/apps/releases", replace: true }, { source: "/apps/releases" }]);
  });

  it("adding an app: an unconfigured Studio, the installer's refusal verbatim, and other failures", async () => {
    const deps = fixture({ webUiEnabled: true }); const app = createApp(deps);
    const post = () => app.request("http://127.0.0.1/api/studio/apps/install", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "/apps/releases" }) });
    expect((await post()).status).toBe(503);
    deps.installStudioApp = async () => { throw Object.assign(new Error("app.json: entry \"dist/app.js\" does not exist"), { name: "StudioAppRefused" }); };
    const refused = await post();
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ error: "app_refused", message: "app.json: entry \"dist/app.js\" does not exist" });
    deps.installStudioApp = async () => { throw new Error("This Studio has no SDK installer"); };
    const failed = await post();
    expect(failed.status).toBe(500);
    expect((await failed.json()).error).toBe("studio_app_install_failed");
    // Stopped partway: its own code, never a refusal (the app may be partly added).
    deps.installStudioApp = async () => { throw Object.assign(new Error("The installer was stopped after 120 seconds before it finished."), { name: "StudioAppStopped" }); };
    const stopped = await post();
    expect(stopped.status).toBe(500);
    expect(await stopped.json()).toEqual({ error: "installer_stopped", message: "The installer was stopped after 120 seconds before it finished." });
    // Copied but not enabled: its own code, never a refusal (the files are in the Studio).
    deps.installStudioApp = async () => { throw Object.assign(new Error("The app was installed but could not be enabled."), { name: "StudioAppPartial" }); };
    const partial = await post();
    expect(partial.status).toBe(409);
    expect(await partial.json()).toEqual({ error: "app_partly_added", message: "The app was installed but could not be enabled." });
  });

  it("lists the apps the Studio ships and turns one on, with the owner's token, passing only a plain id", async () => {
    const deps = fixture({ webUiEnabled: true, missionControlBearerToken: TOKEN }); const app = createApp(deps);
    const seen: string[] = [];
    deps.shippedStudioApps = () => [{ id: "files", name: "Files", on: true }, { id: "observatory", name: "Observatory", on: false }];
    let restarted: (v: { id: string; name: string; state: "active" }) => void = () => {};
    const asked: unknown[] = [];
    deps.enableStudioApp = async (id, opts) => { seen.push(id); asked.push(opts); return { app: { id, name: "Observatory", on: false }, done: new Promise((resolve) => { restarted = resolve; }) }; };
    const auth = { Authorization: `Bearer ${TOKEN}` };
    expect((await app.request("http://127.0.0.1/api/studio/apps/shipped")).status).toBe(401);
    const listed = await app.request("http://127.0.0.1/api/studio/apps/shipped", { headers: auth });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ apps: [{ id: "files", name: "Files", on: true }, { id: "observatory", name: "Observatory", on: false }] });
    const post = (body: unknown, withAuth = true) => app.request("http://127.0.0.1/api/studio/apps/enable", { method: "POST",
      headers: { "content-type": "application/json", ...(withAuth ? auth : {}) }, body: JSON.stringify(body) });
    expect((await post({ id: "observatory" }, false)).status).toBe(401);
    for (const body of [{}, { id: "" }, { id: "../observatory" }, { id: "observatory/x" }, { id: 7 }, { id: "observatory", wait: "no" }]) {
      const refused = await post(body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(["invalid_app_id", "invalid_request"]).toContain((await refused.json()).error);
    }
    expect(seen).toEqual([]);
    // The CLI's way: it waits for the Studio's restart and gets the runtime's report.
    const waiting = post({ id: "observatory" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    restarted({ id: "observatory", name: "Observatory", state: "active" });
    const on = await waiting;
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ id: "observatory", name: "Observatory", state: "active" });
    // The Studio host's way: 202 as soon as it's checked, since it restarts with the Studio.
    const accepted = await post({ id: "observatory", wait: false });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ id: "observatory", name: "Observatory", state: "restarting" });
    expect(seen).toEqual(["observatory", "observatory"]);
    // The host's ask restarts a moment after it's answered, so the answer reaches the page before the host stops; the CLI's starts at once.
    expect(asked).toEqual([undefined, { startAfterMs: 1_000 }]);
    // Already on: the runtime's own report on it, even to a background ask (here it's on but failing), never an assumed "active".
    const report = { id: "files", name: "Files", state: "failed" as const, error: "files: surface entry missing (files.html)", already: true as const };
    deps.enableStudioApp = async (id) => ({ app: { id, name: "Files", on: true }, done: Promise.resolve(report) });
    const already = await post({ id: "files", wait: false });
    expect(already.status).toBe(200);
    expect(await already.json()).toEqual(report);
  });

  it("turning an app on: an unconfigured Studio, one it doesn't ship, no installed release, and other failures", async () => {
    const deps = fixture({ webUiEnabled: true }); const app = createApp(deps);
    const post = () => app.request("http://127.0.0.1/api/studio/apps/enable", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "herdr" }) });
    expect((await post()).status).toBe(503);
    expect((await app.request("http://127.0.0.1/api/studio/apps/shipped")).status).toBe(503);
    deps.enableStudioApp = async () => { throw Object.assign(new Error("This Studio doesn't ship an app called herdr. It ships: files, observatory."), { name: "StudioAppNotShipped" }); };
    const notShipped = await post();
    expect(notShipped.status).toBe(404);
    expect(await notShipped.json()).toEqual({ error: "app_not_shipped", message: "This Studio doesn't ship an app called herdr. It ships: files, observatory." });
    deps.enableStudioApp = async (id) => ({ app: { id, name: "Herdr", on: false }, done: Promise.reject(new Error("studio.json's profileKeep isn't a list, so nothing was changed.")) });
    const failed = await post();
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "studio_app_enable_failed", message: "studio.json's profileKeep isn't a list, so nothing was changed." });
    // Refusals before anything stops: a page missing from the release, and a restart this platform can't do safely.
    deps.enableStudioApp = async () => { throw Object.assign(new Error("Herdr can't be turned on here: its page isn't in this Studio's release. Nothing was changed."), { name: "StudioAppIncomplete" }); };
    const incomplete = await post();
    expect(incomplete.status).toBe(409);
    expect((await incomplete.json()).error).toBe("app_incomplete");
    deps.enableStudioApp = async () => { throw Object.assign(new Error("Turning Herdr on needs Studio to restart, which OpenRig can't do safely on Windows yet. Nothing was changed."), { name: "StudioRestartUnsupported" }); };
    const unsupported = await post();
    expect(unsupported.status).toBe(409);
    expect((await unsupported.json()).error).toBe("restart_unsupported");
    deps.shippedStudioApps = () => null;
    const none = await app.request("http://127.0.0.1/api/studio/apps/shipped");
    expect(none.status).toBe(409);
    expect((await none.json()).error).toBe("no_studio_release");
  });

  it("reports the owned Studio startup state while Core remains healthy", async () => {
    const deps = fixture({ webUiEnabled: true, studioEntry: { state: "starting" } });
    const app = createApp(deps);
    expect(await (await app.request("http://127.0.0.1/healthz")).json()).toMatchObject({ status: "ok", studio: { state: "starting" } });
    expect((await app.request("http://127.0.0.1/", {}, LOCAL)).status).toBe(503);
    deps.studioEntry = { state: "ready", url: "http://127.0.0.1:9440" };
    expect(await (await app.request("http://127.0.0.1/healthz")).json()).toMatchObject({ status: "ok", studio: { state: "ready", url: "http://127.0.0.1:9440" } });
    expect((await app.request("http://127.0.0.1/", {}, LOCAL)).status).toBe(302);
    deps.studioEntry = { state: "failed" };
    expect(await (await app.request("http://127.0.0.1/healthz")).json()).toMatchObject({ status: "ok", studio: { state: "failed" } });
  });


  it("reports every running UI Serve/Funnel address with read state, excluding preview slots and retaining unknowns", async () => {
    const host = "studio.example.ts.net";
    let config: unknown = {
      TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 10000: { HTTPS: true } },
      Web: {
        [host + ":443"]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9440" } } },
        [host + ":8443"]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9440" } } },
        [host + ":10000"]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9481" } } },
      },
      AllowFunnel: { [host + ":8443"]: true },
    };
    let unread = false;
    const watch = serveWatch({ findTailscale: () => "/test/tailscale", log: () => {},
      run: async () => { if (unread) throw new Error("tailscaled unavailable"); return JSON.stringify(config); } });
    let running = await watch.start(9440);
    const entry = { state: "ready" as const, mode: "local" as const, url: "http://127.0.0.1:9440" };
    const deps = fixture({ webUiEnabled: true, studioEntry: entry,
      studioServeConfig: () => watch.serveConfig(), studioServed: () => running });
    const app = createApp(deps);
    const health = async () => (await (await app.request("http://127.0.0.1/healthz")).json()).studio;
    const expected = { origins: ["https://" + host, "https://" + host + ":8443"], publicOrigins: ["https://" + host + ":8443"] };
    expect(await health()).toEqual({ ...entry, served: expected, serveConfig: { state: "read" } });
    expect(running.slots).toBeDefined(); // preview addresses exist, but aren't Studio page choices.

    unread = true;
    expect(await watch.check(running, 9440)).toBeNull();
    expect(await health()).toMatchObject({ ...entry, served: expected, serveConfig: { state: "unread" } });

    // A real successful empty read is different from unknown; the ordinary restart adopts that list.
    unread = false; config = {};
    running = (await watch.check(running, 9440))!;
    deps.studioEntry = { state: "starting" };
    expect((await health()).served).toBeUndefined();
    deps.studioEntry = entry;
    expect(await health()).toEqual({ ...entry, served: { origins: [], publicOrigins: [] }, serveConfig: { state: "read" } });
  });

  it("says on health when Core can't read the owner's Serve config, as unread with its reason, and drops that once it reads", async () => {
    let serve: { state: "read" } | { state: "unread"; reason: string; since: string } | undefined;
    const deps = fixture({ webUiEnabled: true, studioEntry: { state: "ready", url: "http://127.0.0.1:9440" }, studioServeConfig: () => serve });
    const app = createApp(deps);
    const health = async () => (await (await app.request("http://127.0.0.1/healthz")).json()) as { studio: Record<string, unknown> };
    expect((await health()).studio).toEqual({ state: "ready", url: "http://127.0.0.1:9440" }); // not checked yet: nothing claimed
    serve = { state: "unread", reason: "no tailscale CLI on Core's PATH", since: "2026-12-04T10:00:01.000Z" };
    expect((await health()).studio).toEqual({ state: "ready", url: "http://127.0.0.1:9440", serveConfig: serve });
    serve = { state: "read" };
    expect((await health()).studio).toEqual({ state: "ready", url: "http://127.0.0.1:9440", serveConfig: { state: "read" } });
    // The entry still opens Studio either way: a report, never a refusal.
    expect((await app.request("http://127.0.0.1/", {}, LOCAL)).status).toBe(302);
  });

  it("shows a failed Studio's real reason and its fix on health and the entry page; without one, today's text", async () => {
    const deps = fixture({ webUiEnabled: true, studioEntry: { state: "failed", reason: "Studio here was upgraded to B by a newer OpenRig Core.", command: "mv \"/w/b\" \"/w/b.kept\"" } });
    const app = createApp(deps);
    expect(await (await app.request("http://127.0.0.1/healthz")).json()).toMatchObject({ studio: { state: "failed",
      reason: "Studio here was upgraded to B by a newer OpenRig Core.", command: "mv \"/w/b\" \"/w/b.kept\"" } });
    const page = await app.request("http://127.0.0.1/", {}, LOCAL);
    expect(page.status).toBe(503);
    expect(await page.text()).toBe("Studio is unavailable. Studio here was upgraded to B by a newer OpenRig Core.\nRun: mv \"/w/b\" \"/w/b.kept\"");
    deps.studioEntry = { state: "failed" };
    expect(await (await app.request("http://127.0.0.1/", {}, LOCAL)).text()).toBe("Studio is unavailable. See the daemon log.");
  });

  it("on a failed Studio, says first what Core already changed, then the reason and its fix", async () => {
    const deps = fixture({ webUiEnabled: true, studioEntry: { state: "failed", notice: "Rolled Studio back from B to A, the kept release this Core ships.",
      reason: "Another release operation owns operation.lock.", command: "node /t inspect" } });
    const app = createApp(deps);
    expect(await (await app.request("http://127.0.0.1/healthz")).json()).toMatchObject({ studio: { state: "failed",
      notice: "Rolled Studio back from B to A, the kept release this Core ships.", reason: "Another release operation owns operation.lock." } });
    expect(await (await app.request("http://127.0.0.1/", {}, LOCAL)).text()).toBe("Rolled Studio back from B to A, the kept release this Core ships.\n"
      + "Studio is unavailable. Another release operation owns operation.lock.\nRun: node /t inspect");
  });

  it("while Studio starts again after a rollback, still says what Core already changed", async () => {
    const deps = fixture({ webUiEnabled: true, studioEntry: { state: "starting", notice: "Rolled Studio back from B to A, the kept release this Core ships." } });
    const app = createApp(deps);
    expect(await (await app.request("http://127.0.0.1/", {}, LOCAL)).text())
      .toBe("Rolled Studio back from B to A, the kept release this Core ships.\nStudio is starting. Reload this page shortly.");
    deps.studioEntry = { state: "starting" };
    expect(await (await app.request("http://127.0.0.1/", {}, LOCAL)).text()).toBe("Studio is starting. Reload this page shortly.");
  });

  it("while Core tries Studio again after a failure, the entry page keeps that failure's reason and command instead of flipping to starting", async () => {
    const reason = "Studio here was upgraded to B by a newer OpenRig Core.", command = "node \"/t\" rollback --workspace \"/w\"";
    const deps = fixture({ webUiEnabled: true, studioEntry: { state: "starting", reason, command } });
    const app = createApp(deps);
    const page = await app.request("http://127.0.0.1/", {}, LOCAL);
    expect(page.status).toBe(503);
    expect(await page.text()).toBe(`Studio is unavailable. ${reason}\nRun: ${command}`);
    expect(await (await app.request("http://127.0.0.1/healthz")).json()).toMatchObject({ studio: { state: "starting", reason, command } });
  });

  it("after a rollback, the first visit to a ready Studio says what Core changed and links on to Studio; later visits go straight there", async () => {
    const notice = "Rolled Studio back from B to A, the kept release this Core ships.";
    const deps = fixture({ webUiEnabled: true, studioEntry: { state: "ready", url: "http://127.0.0.1:9440", notice } });
    const app = createApp(deps);
    const first = await app.request("http://127.0.0.1/rigs?view=all", {}, LOCAL);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toMatch(/^text\/html/);
    const body = await first.text();
    expect(body).toContain(`<p>${notice}</p>`);
    expect(body).toContain(`<a href="http://127.0.0.1:9440/rigs?view=all">Open Studio</a>`);
    const next = await app.request("http://127.0.0.1/rigs?view=all", {}, LOCAL);
    expect(next.status).toBe(302);
    expect(next.headers.get("location")).toBe("http://127.0.0.1:9440/rigs?view=all");
    // Health and the CLI read the notice as before.
    expect(await (await app.request("http://127.0.0.1/healthz")).json()).toMatchObject({ studio: { state: "ready", url: "http://127.0.0.1:9440", notice } });
    // A later rollback's ready entry is news again; a ready entry with no notice goes straight to Studio.
    deps.studioEntry = { state: "ready", url: "http://127.0.0.1:9440", notice: "Rolled Studio back from C to A, the kept release this Core ships." };
    expect((await app.request("http://127.0.0.1/", {}, LOCAL)).status).toBe(200);
    expect((await app.request("http://127.0.0.1/", {}, LOCAL)).status).toBe(302);
    deps.studioEntry = { state: "ready", url: "http://127.0.0.1:9440" };
    const plain = await app.request("http://127.0.0.1/", {}, LOCAL);
    expect(plain.status).toBe(302);
    expect(plain.headers.get("location")).toBe("http://127.0.0.1:9440/");
  });

  it("defaults to true and turns off through the existing setting", () => {
    const prior = process.env.OPENRIG_UI_ENABLED;
    try {
      delete process.env.OPENRIG_UI_ENABLED;
      expect(new SettingsStore().resolveOne("ui.enabled")).toMatchObject({ value: true, source: "default" });
      process.env.OPENRIG_UI_ENABLED = "false";
      expect(new SettingsStore().resolveOne("ui.enabled").value).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.OPENRIG_UI_ENABLED; else process.env.OPENRIG_UI_ENABLED = prior;
    }
  });

  it("serves no UI page, asset or SPA route with the UI off, and names the setting", async () => {
    const app = createApp(fixture({ terminalBearerToken: TOKEN }));
    const paths = ["/", "/index.html", "/specs", "/rigs/rig-1/nodes/dev.impl", "/assets/app.js", "/apiX",
      "/classic", "/classic/", "/classic/specs", "/classic/assets/app.js"];
    // The same answer whichever computer asks, so `rig ui open` reads it the same way.
    for (const env of [undefined, LOCAL, REMOTE]) {
      for (const path of paths) {
        const res = await app.request(path, {}, env);
        const body = await res.text();
        expect(res.status, path).toBe(404);
        expect(res.headers.get("x-openrig-web-ui"), path).toBe("off");
        expect(body, path).toBe(WEB_UI_OFF_MESSAGE);
        expect(body, path).toContain("rig config set ui.enabled true");
        expect(body, path).not.toContain("OpenRig UI");
        expect(body, path).not.toContain(TOKEN);
      }
    }
  });

  it("serves the classic UI again when enabled", async () => {
    const app = createApp(fixture({ webUiEnabled: true }));
    const res = await app.request("/classic/specs", {}, LOCAL);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(UI_INDEX_HTML);
    expect((await app.request("/classic/assets/app.js", {}, LOCAL)).status).toBe(200);
  });

  it("answers health, API and HTTP terminal routes the same with the UI off and on", async () => {
    const off = createApp(fixture({ terminalBearerToken: TOKEN }));
    const on = createApp(fixture({ terminalBearerToken: TOKEN, webUiEnabled: true }));
    for (const path of ["/healthz", "/api/unknown", "/api/config", "/api/terminal/views", "/api/terminal/status", "/api/terminal/preview?view=x"]) {
      const a = await off.request(path), b = await on.request(path);
      expect(a.status, path).toBe(b.status);
      expect(a.headers.get("x-openrig-web-ui"), path).toBeNull();
    }
  });

  it("registers the production terminal WebSocket with the UI off or on; HTTP terminal auth is unchanged", async () => {
    const offPort = await listen(fixture({ terminalBearerToken: TOKEN }));
    const onPort = await listen(fixture({ terminalBearerToken: TOKEN, webUiEnabled: true }));

    const offUpgrade = await request(offPort, `/api/terminal/seat-1?token=${TOKEN}`, UPGRADE);
    expect(offUpgrade.upgraded).toBe(true);
    expect(offUpgrade.status).toBe(101);
    const onUpgrade = await request(onPort, `/api/terminal/seat-1?token=${TOKEN}`, UPGRADE);
    expect(onUpgrade.upgraded).toBe(true);
    expect(onUpgrade.status).toBe(101);
    // A browser upgrade (own-UI Origin) is refused by the /api browser boundary while the UI is off.
    const offBrowser = await request(offPort, `/api/terminal/seat-1?token=${TOKEN}`, { ...UPGRADE, Origin: `http://127.0.0.1:${offPort}` });
    expect(offBrowser.upgraded).toBe(false);
    expect(offBrowser.status).toBe(403);

    // The guard in front of the HTTP terminal routes stays the same either way.
    for (const [path, headers] of [
      ["/api/terminal/views", {}],
      ["/api/terminal/views", { Authorization: `Bearer ${TOKEN}` }],
      ["/api/terminal/status", {}],
      [`/api/terminal/status?token=${TOKEN}`, {}],
    ] as const) {
      const a = await request(offPort, path, headers), b = await request(onPort, path, headers);
      expect(a.status, `${path} ${JSON.stringify(headers)}`).toBe(b.status);
    }
    expect((await request(offPort, "/api/terminal/views")).status).toBe(401);
  });

  it.each([false, true])("keeps terminal bearer and browser checks with ui.enabled=%s", async (webUiEnabled) => {
    const previous = process.env.OPENRIG_ALLOWED_ORIGINS;
    try {
      process.env.OPENRIG_ALLOWED_ORIGINS = "https://terminal.example.test";
      const port = await listen(fixture({ terminalBearerToken: TOKEN, webUiEnabled }));
      const path = "/api/terminal/lead%40fixture";
      for (const [label, suffix, headers, expected] of [
        ["header", "", { Authorization: `Bearer ${TOKEN}` }, 101],
        ["query", `?token=${TOKEN}`, {}, 101],
        ["missing", "", {}, 401],
        ["wrong", "", { Authorization: "Bearer incorrect-fixture-value" }, 401],
        ["unlisted origin", "", { Authorization: `Bearer ${TOKEN}`, Origin: "https://unlisted.example.test" }, 403],
        ["allowed origin", "", { Authorization: `Bearer ${TOKEN}`, Origin: "https://terminal.example.test" }, 101],
        ["own origin", "", { Authorization: `Bearer ${TOKEN}`, Origin: `http://127.0.0.1:${port}` }, webUiEnabled ? 101 : 403],
        ["header host waiver", "", { Authorization: `Bearer ${TOKEN}`, Host: "unlisted.example.test" }, 101],
        ["query host", `?token=${TOKEN}`, { Host: "unlisted.example.test" }, 403],
      ] as const) {
        const result = await request(port, path + suffix, { ...UPGRADE, ...headers });
        expect(result.status, label).toBe(expected);
        expect(result.upgraded, label).toBe(expected === 101);
      }
    } finally {
      if (previous === undefined) delete process.env.OPENRIG_ALLOWED_ORIGINS;
      else process.env.OPENRIG_ALLOWED_ORIGINS = previous;
    }
  });

  it("keeps the trusted no-token terminal posture when the web UI is off", async () => {
    const port = await listen(fixture({ terminalBearerToken: null }));
    expect((await request(port, "/api/terminal/lead%40fixture", UPGRADE)).status).toBe(101);
    expect((await request(port, "/api/terminal/lead%40fixture", { ...UPGRADE, Host: "unlisted.example.test" })).status).toBe(403);
  });
});

describe("the classic UI at /classic/, served only to this computer", () => {
  it("serves this computer the classic UI's pages, assets and SPA routes, read from the socket, with the token in index.html", async () => {
    const port = await listen(fixture({ webUiEnabled: true, terminalBearerToken: TOKEN }));
    for (const path of ["/classic/", "/classic/index.html", "/classic/specs", "/classic/rigs/rig-1/nodes/dev.impl"]) {
      const page = await request(port, path);
      expect(page.status, path).toBe(200);
      expect(page.headers["content-type"], path).toMatch(/^text\/html/);
      expect(page.body, path).toContain("<title>OpenRig UI</title>");
      expect(page.body, path).toContain(TOKEN_SCRIPT);
    }
    const asset = await request(port, "/classic/assets/app.js");
    expect(asset.status).toBe(200);
    expect(asset.headers["content-type"]).toContain("text/javascript");
    expect(asset.body).toBe("console.log('rig');");
    expect((await request(port, "/classic/assets/missing.js")).status).toBe(404);
    const bare = await request(port, "/classic?view=all");
    expect(bare.status).toBe(302);
    expect(bare.headers.location).toBe("/classic/?view=all");
    // The Host header is the client's to write; the socket decides.
    expect((await request(port, "/classic/", { Host: "box.example.test" })).status).toBe(200);
  });

  it.each(["::1", "::ffff:127.0.0.1", "127.0.0.2"])("counts a %s peer as this computer", async (address) => {
    const app = createApp(fixture({ webUiEnabled: true }));
    const res = await app.request("http://127.0.0.1/classic/", {}, peer(address));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(UI_INDEX_HTML);
  });

  it("answers another computer's request for the classic UI with 403 and the address to open on this computer, whatever its Host says", async () => {
    const app = createApp(fixture({ webUiEnabled: true, terminalBearerToken: TOKEN }));
    for (const address of ["192.0.2.10", "100.64.0.7", "::ffff:192.0.2.10", "2001:db8::7"]) {
      for (const path of ["/classic", "/classic/", "/classic/index.html", "/classic/specs", "/classic/assets/app.js"]) {
        for (const host of ["127.0.0.1", "localhost", "box.example.test"]) {
          const label = `${address} ${host}${path}`;
          const res = await app.request(`http://${host}${path}`, {}, peer(address));
          const body = await res.text();
          expect(res.status, label).toBe(403);
          expect(body, label).toBe(classicUiLocalOnlyMessage(7433));
          expect(res.headers.get("location"), label).toBeNull();
          expect(body, label).not.toContain(TOKEN);
        }
      }
    }
    expect(classicUiLocalOnlyMessage(7433)).toBe("The classic UI is available only on this computer: open http://127.0.0.1:7433/classic/ there.\n");
    // An in-process request has no socket, so it isn't this computer either.
    expect((await app.request("http://127.0.0.1/classic/")).status).toBe(403);
    // Nor is a local proxy relaying someone else's request: it reaches the daemon from loopback with a forwarding header.
    for (const header of ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "via"]) {
      const res = await app.request("http://127.0.0.1/classic/", { headers: { [header]: "192.0.2.10" } }, peer("127.0.0.1"));
      expect(res.status, header).toBe(403);
      expect(await res.text(), header).not.toContain(TOKEN);
    }
  });

  it("serves another computer no page at the root or any other UI path, never the classic UI, whatever Studio's state", async () => {
    const deps = fixture({ webUiEnabled: true, terminalBearerToken: TOKEN });
    const app = createApp(deps);
    const entries: AppDeps["studioEntry"][] = [undefined, { state: "ready", url: "http://127.0.0.1:9440" }, { state: "starting" }, { state: "failed" }];
    for (const entry of entries) {
      deps.studioEntry = entry;
      for (const path of ["/", "/index.html", "/specs", "/rigs/rig-1/nodes/dev.impl", "/assets/app.js", "/apiX"]) {
        const label = `${entry?.state ?? "no Studio"} ${path}`;
        const res = await app.request(`http://127.0.0.1${path}`, {}, REMOTE);
        const body = await res.text();
        expect(res.status, label).toBe(404);
        expect(body, label).toBe(WEB_UI_NOT_SERVED_HERE_MESSAGE);
        expect(res.headers.get("location"), label).toBeNull();
        expect(res.headers.get("x-openrig-web-ui"), label).toBeNull();
        expect(body, label).not.toContain("OpenRig UI");
        expect(body, label).not.toContain(TOKEN);
      }
    }
    expect(WEB_UI_NOT_SERVED_HERE_MESSAGE).toBe(
      "OpenRig's web UI isn't served on this address. Open Studio from this computer, or through your Tailscale Serve address.\n");
    // Health and the API keep answering another computer as before.
    expect((await app.request("http://127.0.0.1/healthz", {}, REMOTE)).status).toBe(200);
    expect((await app.request("http://127.0.0.1/api/unknown", {}, REMOTE)).status).toBe(404);
  });

  it("sends this computer from the root and other pages to the classic UI at the same path when there's no packaged Studio", async () => {
    const app = createApp(fixture({ webUiEnabled: true }));
    for (const [path, location] of [
      ["/", "/classic/"],
      ["/specs?view=all", "/classic/specs?view=all"],
      ["/rigs/rig-1/nodes/dev.impl", "/classic/rigs/rig-1/nodes/dev.impl"],
    ] as const) {
      const res = await app.request(`http://127.0.0.1${path}`, {}, LOCAL);
      expect(res.status, path).toBe(302);
      expect(res.headers.get("location"), path).toBe(location);
    }
    // Without the classic UI's files either, there's nothing to send it to.
    const bare = createApp(fixture({ webUiEnabled: true, uiDistDir: nodePath.join(os.tmpdir(), "openrig-ui-absent-fixture") }));
    expect((await bare.request("http://127.0.0.1/", {}, LOCAL)).status).toBe(404);
  });

  it("with a packaged Studio, sends this computer to Studio, and a forwarded request naming another host to no page", async () => {
    const deps = fixture({ webUiEnabled: true, studioEntry: { state: "ready", url: "http://127.0.0.1:9440" } });
    const app = createApp(deps);
    const ready = await app.request("http://127.0.0.1/specs?view=all", {}, LOCAL);
    expect(ready.status).toBe(302);
    expect(ready.headers.get("location")).toBe("http://127.0.0.1:9440/specs?view=all");
    deps.studioEntry = { state: "starting" };
    expect((await app.request("http://localhost/", {}, LOCAL)).status).toBe(503);
    deps.studioEntry = { state: "ready", url: "http://127.0.0.1:9440" };
    const forwarded = await app.request("http://box.example.test/", {}, LOCAL);
    expect(forwarded.status).toBe(404);
    expect(await forwarded.text()).toBe(WEB_UI_NOT_SERVED_HERE_MESSAGE);
    // The classic UI stays at its own address beside Studio.
    expect((await app.request("http://127.0.0.1/classic/", {}, LOCAL)).status).toBe(200);
  });
});
