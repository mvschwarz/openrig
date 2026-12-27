// A save to a paired machine's shared folder crosses the forwarding edge (hostReadThrough), with its versions, an
// earlier version (read?rev) and a file's raw bytes. Pins, on the forwarding machine (B):
//   - POST /api/files/write?host= is forwarded; the origin's status, content type and body come back unchanged, its 409
//     conflict included; every other non-GET stays refused before any dial.
//   - the person (x-openrig-by) crosses unchanged; an actor is re-stamped as the mission-control forward does (session,
//     relay, provenance; the body claim dropped); with none, nothing is refused here and the origin decides.
//   - a save that may have reached the origin (a timeout, a reset, an answer cut off) is indeterminate, never "not saved".
//   - raw bytes cross untouched (bytes that aren't UTF-8 included), with the range answer a media player needs.
// And on the files' machine (A), end to end over real HTTP: a relayed save records relay:v1 or claimed:v1, never
// transport:v1.
// This file imports only names that exist before the change, so the old-source control runs it to its assertions.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostReadThrough, isReadThroughPath } from "../src/domain/hosts/read-through.js";
import { remoteRawRequest } from "../src/domain/hosts/remote-daemon-http.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { filesRoutes } from "../src/routes/files.js";
import { FileWriteService } from "../src/domain/files/file-write-service.js";
import type { HostRegistry, HttpHostEntry } from "../src/domain/hosts/hosts-registry-reader.js";

/** A PNG signature, a NUL, and bytes that aren't valid UTF-8 (a lone 0xff/0xfe and a cut-off 0xc3): decoding them as
 *  text would change them. */
const BINARY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0xe2, 0x82, 0x01, 0xc3]);

interface Sent { url: string; method: string; headers: Record<string, string>; body: string | undefined }

const REGISTRY: HostRegistry = { hosts: [{ id: "host-a", transport: "http", url: "http://host-a.test:7433" }] };

/** B: the forwarding edge, with a fake outbound fetch that records what it sent and answers with `answer`. */
function forwarder(answer: (sent: Sent, init: RequestInit) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const localHits: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => { headers[name] = value; });
    const call: Sent = { url: String(input), method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : undefined };
    sent.push(call);
    return answer(call, init ?? {});
  }) as typeof fetch;
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (key: string, value: unknown) => void;
    set("hostRegistryLoader", () => ({ ok: true, registry: REGISTRY }));
    set("remoteFetchImpl", fakeFetch);
    await next();
  });
  app.use("/api/*", hostReadThrough());
  app.all("/api/files/*", (c) => { localHits.push(`${c.req.method} ${c.req.path}`); return c.json({ local: true }); });
  return { app, sent, localHits };
}

const json = (body: unknown, status = 200, type = "application/json") =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": type } });
const save = (app: Hono, body: unknown, headers: Record<string, string> = {}) =>
  app.request("/api/files/write?host=host-a", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

beforeAll(() => setSelfHostId("host-b"));
afterAll(() => setSelfHostId(null));

describe("the edge admits the shared-folder save, versions and raw bytes, and nothing else new", () => {
  it("versions and raw bytes are allowlisted reads; the save is a POST only", async () => {
    expect(isReadThroughPath("/api/files/versions")).toBe(true);
    expect(isReadThroughPath("/api/files/asset")).toBe(true);
    expect(isReadThroughPath("/api/files/write")).toBe(false);
    const { app, sent } = forwarder(() => json({}));
    // Every other non-GET with a remote host stays refused before any dial, the save's path included under another method.
    for (const [method, path] of [["PUT", "/api/files/write"], ["DELETE", "/api/files/write"], ["POST", "/api/files/read"],
      ["POST", "/api/files/versions"], ["POST", "/api/files/asset"], ["POST", "/api/slices/refresh"]] as const) {
      const res = await app.request(`${path}?host=host-a`, { method, body: "{}", headers: { "Content-Type": "application/json" } });
      expect(res.status, `${method} ${path}`).toBe(405);
      expect(await res.json()).toMatchObject({ error: "cross_host_write_refused", boundary: "MH-3" });
    }
    // A GET on the save's path is not a read the edge forwards.
    expect((await app.request("/api/files/write?host=host-a")).status).toBe(403);
    expect(sent).toEqual([]);
  });
});

describe("a save crosses to the files' machine, and its answer comes back as that machine gave it", () => {
  it("forwards the save to the same path, host stripped, and passes the origin's 200 through", async () => {
    const answer = '{"ok":true,"mtime":1797200000123,"rev":"0123456789abcdef0123456789abcdef01234567"}';
    const { app, sent, localHits } = forwarder(() => json(answer));
    const body = { root: "writing", path: "drafts/chapter.md", content: "# Chapter\n\nnew words — ünïcode\n", baseMtime: 1797200000000 };
    const res = await save(app, body);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.text()).toBe(answer);
    expect(localHits).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.url).toBe("http://host-a.test:7433/api/files/write");
    expect(JSON.parse(sent[0]!.body!)).toEqual(body);
  });

  it("a conflict comes back as the origin said it: 409, its content type and its body, byte for byte", async () => {
    const conflict = '{"ok":false,"conflict":true,"content":"their words\\n","mtime":1797200009999}';
    const { app } = forwarder(() => json(conflict, 409, "application/json; charset=utf-8"));
    const res = await save(app, { root: "writing", path: "a.md", content: "mine", baseMtime: 1 });
    expect(res.status).toBe(409);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await res.text()).toBe(conflict);
  });

  it("the origin's other answers pass through too (404 gone, Core's own 409 write_conflict)", async () => {
    for (const [status, text] of [[404, '{"gone":true}'], [409, '{"error":"write_conflict","currentMtime":"x","currentContentHash":"y"}']] as const) {
      const { app } = forwarder(() => json(text, status));
      const res = await save(app, { root: "w", path: "a.md", content: "x", baseMtime: 1 });
      expect(res.status).toBe(status);
      expect(await res.text()).toBe(text);
    }
  });

  it("the person crosses unchanged; with no actor named, only the relay is stamped and the body goes as sent", async () => {
    const by = '{"person":"pat"}';
    const { app, sent } = forwarder(() => json({ ok: true }));
    const raw = '{"root":"writing","path":"a.md","content":"x","baseMtime":5}';
    const res = await app.request("/api/files/write?host=host-a", { method: "POST", headers: { "Content-Type": "application/json", "x-openrig-by": by }, body: raw });
    expect(res.status).toBe(200);
    expect(sent[0]!.headers["x-openrig-by"]).toBe(by);
    expect(sent[0]!.headers["x-openrig-relay"]).toBe("host-b");
    expect(sent[0]!.headers["x-openrig-session"]).toBeUndefined();
    expect(sent[0]!.headers["x-openrig-provenance"]).toBeUndefined();
    expect(sent[0]!.headers["content-type"]).toBe("application/json");
    expect(sent[0]!.body).toBe(raw);
  });

  it("an actor is re-stamped as the mission-control forward does: session header -> transport:v1, body claim dropped", async () => {
    const { app, sent } = forwarder(() => json({ ok: true }));
    await save(app, { root: "w", path: "a.md", content: "x", baseMtime: 1, actor: "mallory@lab" }, { "X-OpenRig-Session": "lead@lab" });
    expect(sent[0]!.headers).toMatchObject({ "x-openrig-session": "lead@lab", "x-openrig-relay": "host-b", "x-openrig-provenance": "transport:v1" });
    expect(JSON.parse(sent[0]!.body!)).toEqual({ root: "w", path: "a.md", content: "x", baseMtime: 1 });
  });

  it("a body actor alone is carried as a claim (claimed:v1), never upgraded", async () => {
    const { app, sent } = forwarder(() => json({ ok: true }));
    await save(app, { root: "w", path: "a.md", content: "x", baseMtime: 1, actor: "ui-user@lab" });
    expect(sent[0]!.headers).toMatchObject({ "x-openrig-session": "ui-user@lab", "x-openrig-provenance": "claimed:v1" });
    expect(JSON.parse(sent[0]!.body!)).not.toHaveProperty("actor");
  });
});

describe("a save that may have reached the files' machine is never reported as not saved", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("no answer within the save deadline: 502 remote_write_indeterminate, outcome indeterminate", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { app, sent } = forwarder((_sent, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }));
    const pending = save(app, { root: "w", path: "a.md", content: "x", baseMtime: 1 });
    // The deadline is armed before the request is handed to fetch: once it's there, run the clock past it.
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(10_001);
    const res = await pending;
    expect(res.status).toBe(502);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ error: "remote_write_indeterminate", outcome: "indeterminate", hostId: "host-a" });
    expect(String(body.message)).toMatch(/unknown/);
    expect(String(body.message)).not.toMatch(/nothing was saved/);
  });

  it("a reset after the request left is indeterminate; a refused connection is not sent", async () => {
    const reset = forwarder(() => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); });
    const r1 = await save(reset.app, { root: "w", path: "a.md", content: "x", baseMtime: 1 });
    expect(r1.status).toBe(502);
    expect(await r1.json()).toMatchObject({ error: "remote_write_indeterminate", outcome: "indeterminate" });
    const refused = forwarder(() => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); });
    const r2 = await save(refused.app, { root: "w", path: "a.md", content: "x", baseMtime: 1 });
    expect(r2.status).toBe(502);
    expect(await r2.json()).toMatchObject({ error: "remote_write_failed", outcome: "not_sent" });
  });

  it("over real HTTP: an answer cut off mid-body after the save arrived is indeterminate", async () => {
    let received = "";
    const server = createServer(async (req, res) => {
      for await (const chunk of req) received += String(chunk);
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "200" });
      res.flushHeaders();
      res.write('{"ok":');
      setTimeout(() => res.destroy(), 20);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const app = new Hono();
    app.use("*", async (c, next) => {
      (c.set.bind(c) as (k: string, v: unknown) => void)("hostRegistryLoader",
        () => ({ ok: true, registry: { hosts: [{ id: "host-a", transport: "http", url: `http://127.0.0.1:${port}` }] } }));
      await next();
    });
    app.use("/api/*", hostReadThrough());
    try {
      const res = await save(app, { root: "w", path: "a.md", content: "landed?", baseMtime: 1 });
      expect(JSON.parse(received)).toMatchObject({ content: "landed?" });
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ error: "remote_write_indeterminate", outcome: "indeterminate" });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("versions and an earlier version cross with their query", () => {
  it("GET versions and read?rev are forwarded with root, path and rev; the origin's answer comes back verbatim", async () => {
    const versions = '{"ok":true,"store":"git","versions":[{"rev":"aaaa","at":"2026-12-16T01:00:00Z","by":"pat","note":"saved in Studio"}]}';
    const old = '{"ok":true,"kind":"text","content":"older words\\n","rev":"aaaa"}';
    const { app, sent } = forwarder((call) => json(call.url.includes("/versions") ? versions : old));
    const v = await app.request("/api/files/versions?root=writing&path=a%2Fscript.md&host=host-a");
    expect(v.status).toBe(200);
    expect(await v.text()).toBe(versions);
    const rev = "0123456789abcdef0123456789abcdef01234567";
    const r = await app.request(`/api/files/read?root=writing&path=a%2Fscript.md&rev=${rev}&host=host-a`);
    expect(await r.text()).toBe(old);
    expect(sent.map((s) => [s.method, s.url])).toEqual([
      ["GET", "http://host-a.test:7433/api/files/versions?root=writing&path=a%2Fscript.md"],
      ["GET", `http://host-a.test:7433/api/files/read?root=writing&path=a%2Fscript.md&rev=${rev}`],
    ]);
  });
});

describe("remoteRawRequest: opt-in method, body, headers and bytes; the default unchanged", () => {
  const HOST: HttpHostEntry = { id: "host-a", transport: "http", url: "http://host-a.test:7433" };

  it("stream mode returns the answer's bytes untouched, with the named headers", async () => {
    const fetchImpl = (async () => new Response(new Uint8Array(BINARY), { status: 206,
      headers: { "Content-Type": "image/png", "Content-Range": "bytes 0-17/18", "Accept-Ranges": "bytes" } })) as typeof fetch;
    const res = await remoteRawRequest(HOST, "/api/files/asset", { timeoutMs: 1000, fetchImpl, env: {}, as: "stream",
      passHeaders: ["Content-Range", "Accept-Ranges"] } as Parameters<typeof remoteRawRequest>[2]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const stream = (res as unknown as { bodyStream?: ReadableStream<Uint8Array> }).bodyStream;
    const bytes = stream ? Buffer.from(await new Response(stream).arrayBuffer()) : undefined;
    expect(bytes && bytes.equals(BINARY)).toBe(true);
    expect(res.headers).toEqual({ "Content-Range": "bytes 0-17/18", "Accept-Ranges": "bytes" });
  });

  it("sends the opted-in method, body and headers after the bearer", async () => {
    let seen: RequestInit | undefined;
    const fetchImpl = (async (_u: RequestInfo | URL, init?: RequestInit) => { seen = init; return json({ ok: true }); }) as typeof fetch;
    const res = await remoteRawRequest(HOST, "/api/files/write", { timeoutMs: 1000, fetchImpl, env: {},
      method: "POST", body: '{"a":1}', headers: { "X-Test": "1" } } as Parameters<typeof remoteRawRequest>[2]);
    expect(res).toEqual({ ok: true, status: 200, contentType: "application/json", bodyText: '{"ok":true}' });
    expect(seen?.method).toBe("POST");
    expect(seen?.body).toBe('{"a":1}');
    expect(seen?.headers).toEqual({ "X-Test": "1" });
  });

  it("a connection error carries its code, so a caller can tell 'never reached' apart", async () => {
    const fetchImpl = (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }) as typeof fetch;
    const res = await remoteRawRequest(HOST, "/api/ps", { timeoutMs: 1000, fetchImpl, env: {} });
    expect(res).toMatchObject({ ok: false, kind: "network", causeCode: "ECONNREFUSED" });
  });
});

// B -> A over real HTTP: A is a real files route on loopback; B is the forwarding edge with A in its registry.
describe("end to end over HTTP: raw bytes and a relayed save on the files' machine", () => {
  let dir: string;
  let originServer: ServerType;
  let originPort = 0;
  let forwarding: Hono;
  const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
  const originFetch = (p: string, init?: RequestInit) => fetch(`http://127.0.0.1:${originPort}${p}`, init);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "fwt-e2e-"));
    writeFileSync(join(dir, "clip.png"), BINARY);
    writeFileSync(join(dir, "notes.md"), "# notes\n");
    const allowlist = [{ name: "work", canonicalPath: realpathSync(dir) }];
    const writeService = new FileWriteService({ allowlist, auditFilePath: join(dir, ".audit.jsonl") });
    const filesHost = new Hono();
    filesHost.use("*", async (c, next) => {
      c.set("filesAllowlist" as never, allowlist as never);
      c.set("fileWriteService" as never, writeService as never);
      await next();
    });
    filesHost.route("/api/files", filesRoutes());
    const port = await new Promise<number>((resolve) => {
      originServer = serve({ fetch: filesHost.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
    });
    originPort = port;
    forwarding = new Hono();
    forwarding.use("*", async (c, next) => {
      (c.set.bind(c) as (k: string, v: unknown) => void)("hostRegistryLoader",
        () => ({ ok: true, registry: { hosts: [{ id: "host-a", transport: "http", url: `http://127.0.0.1:${port}` }] } }));
      await next();
    });
    forwarding.use("/api/*", hostReadThrough());
  });
  afterEach(async () => {
    originServer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a file's raw bytes arrive identical, whole and as a range (206, Content-Range, Accept-Ranges)", async () => {
    const whole = await forwarding.request("/api/files/asset?root=work&path=clip.png&host=host-a");
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("image/png");
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await whole.arrayBuffer()).equals(BINARY)).toBe(true);
    const part = await forwarding.request("/api/files/asset?root=work&path=clip.png&host=host-a", { headers: { Range: "bytes=8-13" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 8-13/${BINARY.length}`);
    expect(part.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await part.arrayBuffer()).equals(BINARY.subarray(8, 14))).toBe(true);
    const past = await forwarding.request("/api/files/asset?root=work&path=clip.png&host=host-a", { headers: { Range: "bytes=999-" } });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe(`bytes */${BINARY.length}`);
  });

  it("a save relayed with a seat's session records relay:v1 there (never transport:v1); a body actor records claimed:v1", async () => {
    const target = join(dir, "notes.md");
    const read = () => ({ expectedMtime: statSync(target).mtime.toISOString(), expectedContentHash: sha(readFileSync(target)) });
    const first = await save(forwarding, { root: "work", path: "notes.md", content: "# one\n", ...read() }, { "X-OpenRig-Session": "lead@lab" });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ root: "work", path: "notes.md", newContentHash: sha("# one\n") });
    const second = await save(forwarding, { root: "work", path: "notes.md", content: "# two\n", ...read(), actor: "ui-user@lab" });
    expect(second.status).toBe(200);
    expect(readFileSync(target, "utf8")).toBe("# two\n");
    const rows = readFileSync(join(dir, ".audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows.map((r) => [r.actor, r.identity_provenance])).toEqual([["lead@lab", "relay:v1"], ["ui-user@lab", "claimed:v1"]]);
  });

  it("on the files' machine, a save carrying a relay stamp records relay:v1 or claimed:v1 as resolveRecordedProvenance decides", async () => {
    // Straight to A's route, as B's edge (or an older forwarder) sends it.
    const target = join(dir, "notes.md");
    const post = (content: string, headers: Record<string, string>) => originFetch("/api/files/write", { method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ root: "work", path: "notes.md", content, expectedMtime: statSync(target).mtime.toISOString(),
        expectedContentHash: sha(readFileSync(target)) }) });
    expect((await post("a", { "X-OpenRig-Session": "lead@lab", "X-OpenRig-Relay": "host-b", "X-OpenRig-Provenance": "transport:v1" })).status).toBe(200);
    expect((await post("b", { "X-OpenRig-Session": "lead@lab", "X-OpenRig-Relay": "old-forwarder" })).status).toBe(200);
    expect((await post("c", { "X-OpenRig-Session": "cli@lab" })).status).toBe(200);
    const rows = readFileSync(join(dir, ".audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows.map((r) => r.identity_provenance)).toEqual(["relay:v1", "claimed:v1", "transport:v1"]);
  });

  it("the files' machine's own conflict answer comes back unchanged", async () => {
    const res = await save(forwarding, { root: "work", path: "notes.md", content: "x", expectedMtime: "2000-01-01T00:00:00.000Z",
      expectedContentHash: "stale", actor: "ui-user@lab" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "write_conflict", currentContentHash: sha("# notes\n") });
    expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe("# notes\n");
  });
});

describe("history reads get the composed deadline; other reads keep theirs; a no-content answer passes on", () => {
  afterEach(() => { vi.useRealTimers(); });
  // The origin answers after 5.5 s: past a plain read's 5 s, inside history's 10 s (the origin's 2 s roots plus 5 s read).
  const late = () => forwarder((_sent, init) => new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(json({ ok: true, store: "git", versions: [] })), 5_500);
    init.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal?.reason ?? new Error("aborted")); }, { once: true });
  }));
  const after = async (app: Hono, url: string) => {
    vi.useFakeTimers();
    const pending = app.request(url);
    await vi.advanceTimersByTimeAsync(6_000);
    return pending;
  };
  it("versions and read?rev answer after 5.5 s", async () => {
    for (const url of ["/api/files/versions?root=writing&path=d.md&host=host-a", "/api/files/read?root=writing&path=d.md&rev=abc&host=host-a"]) {
      const res = await after(late().app, url);
      expect(res.status, url).toBe(200);
    }
  });
  it("a plain read keeps its 5 s deadline", async () => {
    const res = await after(late().app, "/api/files/read?root=writing&path=d.md&host=host-a");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_read_failed", failureClass: "unreachable" });
  });
  it("an origin's 204 comes back as 204 with no body", async () => {
    const { app } = forwarder(() => new Response(null, { status: 204 }));
    const res = await app.request("/api/files/versions?root=writing&path=d.md&host=host-a");
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
  });
});
