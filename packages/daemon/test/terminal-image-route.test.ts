// POST /api/terminal/:sessionName/image (routes/terminal-ws.ts): the picture is saved in the seat's writable working folder, with the
// daemon's state folder as fallback. Local typing goes through humanInput, with no Enter, and answers delivered only after typing;
// type: false saves without typing, including when forwarding to a paired machine. Refused typing answers 409 with the saved path;
// a missing local session answers 404 and writes nothing. The GET route reads back only saved picture names.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Hono } from "hono";
import { execFileSync } from "node:child_process";

// A configurable module copy lets this route test replace a file precisely at the check/open boundary.
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>() }));

const TOKEN = "test-image-route-token";
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "openrig image home "));   // a space in it, as some homes have
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]).toString("base64");

let app: Hono;
const typed: string[] = [];
const guarded: string[] = [];
let refuse = false;
let alive = true;
let unconfirmed = false;
const WS = fs.mkdtempSync(path.join(os.tmpdir(), "openrig image ws "));
const CWDS: Record<string, string> = { "ws@rig": WS, "ro@rig": path.join(WS, "readonly"), "odd@rig": path.join(WS, "odd"), "link@rig": path.join(WS, "link") };

beforeAll(async () => {
  process.env.OPENRIG_HOME = HOME;
  vi.resetModules();
  const { registerTerminalWs } = await import("../src/routes/terminal-ws.js");
  app = new Hono();
  app.use("*", async (c, next) => {
    c.set("tmuxAdapter" as never, {
      hasSession: async () => alive,
      sendKeys: async (_s: string, keys: string[]) => { typed.push(`keys:${keys.join(",")}`); return { ok: true }; },
      sendText: async (_s: string, text: string) => {
        typed.push(`text:${text}`);
        if (unconfirmed) return { ok: false, code: "tmux_deadline", inputIssued: true, message: "completion unknown" };
        return refuse ? { ok: false, code: "input_guard_refused", inputIssued: false, message: "a draft is at the prompt" } : { ok: true };
      },
      humanInput: async (s: string, write: () => Promise<void>) => { guarded.push(s); await write(); },
    });
    // The seats' working folders, as Core's node record keeps them: ws@rig's is WS; any other seat has none known.
    c.set("db" as never, { prepare: () => ({ get: (n: string) => (n in CWDS ? { cwd: CWDS[n] } : undefined) }) });
    await next();
  });
  registerTerminalWs(app, (() => () => new Response(null, { status: 426 })) as never, { bearerToken: TOKEN });
});

afterAll(() => { fs.rmSync(HOME, { recursive: true, force: true }); fs.rmSync(WS, { recursive: true, force: true }); });

const post = (session: string, data: unknown) => app.request(`/api/terminal/${encodeURIComponent(session)}/image`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
  body: JSON.stringify({ data }),
});

describe("the terminal image route", () => {
  it("types the written file's path through the typing guard, spaces escaped, with no Enter, and answers delivered", async () => {
    typed.length = 0; guarded.length = 0; refuse = false; alive = true;
    const r = await post("dev@rig", PNG);
    expect(r.status).toBe(200);
    const out = await r.json() as { delivered: boolean; path: string };
    expect(out.delivered).toBe(true);
    expect(out.path.startsWith(path.join(HOME, "uploads", "dev@rig"))).toBe(true);
    expect(fs.existsSync(out.path)).toBe(true);
    expect(guarded).toEqual(["dev@rig"]);
    expect(typed).toEqual([`text:${out.path.replace(/([\\ ])/g, "\\$1")} `]);   // no keys frame: never an Enter
  });

  it("a refused typing answers 409 with the path it wrote, never delivered", async () => {
    typed.length = 0; refuse = true; alive = true;
    const r = await post("dev@rig", PNG);
    expect(r.status).toBe(409);
    const out = await r.json() as { error: string; reason: string; path: string };
    expect(out).toMatchObject({ error: "image_not_delivered", reason: "input_guard_refused" });
    expect(fs.existsSync(out.path)).toBe(true);
    expect(typed.some((t) => t.startsWith("keys:"))).toBe(false);
  });

  it("a missing session answers 404 and writes nothing; a non-image answers 400", async () => {
    refuse = false; alive = false;
    const before = fs.existsSync(path.join(HOME, "uploads", "gone@rig"));
    const r = await post("gone@rig", PNG);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "session_not_found" });
    expect(fs.existsSync(path.join(HOME, "uploads", "gone@rig"))).toBe(before);
    alive = true;
    const bad = await post("dev@rig", Buffer.from("#!/bin/sh\n").toString("base64"));
    expect(bad.status).toBe(400);
  });
});

describe("the terminal image route: saved, not typed; and read back by name", () => {
  it("does not serve a pre-existing final symlink", async () => {
    const dir = path.join(HOME, "uploads", "linkfile@rig"); fs.mkdirSync(dir, { recursive: true });
    const name = "pasted-20260101T120000-link.png", target = path.join(HOME, "link-target.png");
    fs.writeFileSync(target, Buffer.from(PNG, "base64")); fs.symlinkSync(target, path.join(dir, name));
    const r = await app.request(`/api/terminal/linkfile%40rig/image/${name}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(r.status).toBe(404);
  });
  it.skipIf(process.platform === "win32")("rejects a named pipe without waiting for a writer", async () => {
    const dir = path.join(HOME, "uploads", "pipe@rig"); fs.mkdirSync(dir, { recursive: true });
    const name = "pasted-20260101T120000-pipe.png";
    execFileSync("mkfifo", [path.join(dir, name)]);
    const r = await app.request(`/api/terminal/pipe%40rig/image/${name}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(r.status).toBe(404);
  });
  it("never reads through a final link swapped after checking a saved picture", async () => {
    const dir = path.join(HOME, "uploads", "swap@rig"); fs.mkdirSync(dir, { recursive: true });
    const name = "pasted-20260101T120000-swap.png", file = path.join(dir, name), outside = path.join(HOME, "outside.txt");
    fs.writeFileSync(file, Buffer.from(PNG, "base64")); fs.writeFileSync(outside, "outside bytes");
    const lstat = fs.lstatSync, open = fs.openSync;
    const swap = () => { fs.rmSync(file, { force: true }); fs.symlinkSync(outside, file); };
    // Exercise both implementations' check/open boundary. Reading a checked fd stays pinned even after its name changes.
    const ls = vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
      const result = lstat(p, opts as never); if (p === file) swap(); return result;
    }) as typeof fs.lstatSync);
    const op = vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const fd = open(...args); if (args[0] === file) swap(); return fd;
    });
    try {
      const r = await app.request(`/api/terminal/swap%40rig/image/${name}`, { headers: { authorization: `Bearer ${TOKEN}` } });
      if (r.status === 200) expect(Buffer.from(await r.arrayBuffer())).toEqual(Buffer.from(PNG, "base64"));
      else expect(r.status).toBe(404);
    } finally { ls.mockRestore(); op.mockRestore(); fs.rmSync(file, { force: true }); }
  });
  it("type: false saves the picture and answers its path, typing nothing (a Conversation send carries the path itself)", async () => {
    typed.length = 0; guarded.length = 0; refuse = false; alive = true;
    const r = await app.request(`/api/terminal/${encodeURIComponent("dev@rig")}/image`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ data: PNG, type: false }),
    });
    expect(r.status).toBe(200);
    const out = await r.json() as { saved: boolean; delivered?: boolean; path: string; type: string };
    expect(out.saved).toBe(true); expect(out.delivered).toBeUndefined(); expect(out.type).toBe("image/png");
    expect(fs.existsSync(out.path)).toBe(true);
    expect(typed).toEqual([]); expect(guarded).toEqual([]);
  });

  it("reads a saved picture back by its own name, with the token; never another name, another folder or without the token", async () => {
    alive = true;
    const saved = await (await app.request(`/api/terminal/${encodeURIComponent("dev@rig")}/image`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ data: PNG, type: false }),
    })).json() as { path: string };
    const name = path.basename(saved.path);
    const get = (session: string, n: string, auth = true) => app.request(`/api/terminal/${encodeURIComponent(session)}/image/${encodeURIComponent(n)}`, { headers: auth ? { authorization: `Bearer ${TOKEN}` } : {} });
    const ok = await get("dev@rig", name);
    expect(ok.status).toBe(200); expect(ok.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await ok.arrayBuffer()).equals(fs.readFileSync(saved.path))).toBe(true);
    expect((await get("dev@rig", name, false)).status).toBe(401);
    expect((await get("other@rig", name)).status).toBe(404);
    for (const bad of ["../../secret.png", "notes.txt", ".hidden.png", "pasted-x.png"]) expect((await get("dev@rig", bad)).status).toBe(404);
  });
});

describe("the terminal image route for a paired machine's seat (?host=)", () => {
  it("saves there (type: false only) and reads back from there, through the registered machine; an unknown machine or typing is refused", async () => {
    const http = await import("node:http");
    const seen: string[] = [];
    const remote = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method === "POST" && req.url === "/api/terminal/far%40rig/image") {
        let b = ""; req.on("data", (d) => { b += d; }); req.on("end", () => { const j = JSON.parse(b); seen.push(`type=${j.type}`);
          res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, saved: true, path: "/far/home/uploads/far@rig/pasted-20260101T120000-abc123.png" })); });
        return;
      }
      if (req.method === "GET" && req.url === "/api/terminal/far%40rig/image/pasted-20260101T120000-abc123.png") { res.writeHead(200, { "content-type": "image/png" }); res.end(Buffer.from([0x89, 0x50])); return; }
      res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "image_not_found" }));
    });
    await new Promise<void>((r) => remote.listen(0, "127.0.0.1", () => r()));
    const port = (remote.address() as { port: number }).port;
    fs.writeFileSync(path.join(HOME, "hosts.yaml"), `hosts:\n  - id: box-far\n    transport: http\n    url: http://127.0.0.1:${port}\n`);
    try {
      const post = (q: string, body: unknown) => app.request(`/api/terminal/${encodeURIComponent("far@rig")}/image?host=${q}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
      const saved = await post("box-far", { data: PNG, type: false });
      expect(saved.status).toBe(200);
      const savedBody = (await saved.json()) as { path: string; host?: string };
      expect(savedBody.path).toBe("/far/home/uploads/far@rig/pasted-20260101T120000-abc123.png");
      expect(savedBody.host).toBe("box-far");   // says which machine it reached
      expect(seen).toContain("type=false");
      expect((await post("box-far", { data: PNG })).status).toBe(409);   // typed: not from here
      expect((await post("box-nope", { data: PNG, type: false })).status).toBe(404);
      const read = await app.request(`/api/terminal/${encodeURIComponent("far@rig")}/image/pasted-20260101T120000-abc123.png?host=box-far`, { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(read.status).toBe(200); expect(read.headers.get("content-type")).toBe("image/png");
      expect((await app.request(`/api/terminal/${encodeURIComponent("far@rig")}/image/pasted-20260101T120000-abc123.png?host=box-far`)).status).toBe(401);
    } finally { remote.close(); fs.rmSync(path.join(HOME, "hosts.yaml"), { force: true }); }
  });
});

describe("the picture goes into the seat's own working folder (.openrig/uploads, ignored by git), else the state folder, said", () => {
  const save = (session: string) => app.request(`/api/terminal/${encodeURIComponent(session)}/image`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ data: PNG, type: false }) });
  it("saves in <cwd>/.openrig/uploads with its own '*' .gitignore, and reads it back from there", async () => {
    const r = await save("ws@rig"); const body = await r.json() as { path: string; where: string };
    expect(r.status).toBe(200); expect(body.where).toBe("workspace");
    expect(path.dirname(body.path)).toBe(path.join(fs.realpathSync(WS), ".openrig", "uploads"));
    expect(fs.readFileSync(path.join(WS, ".openrig", "uploads", ".gitignore"), "utf8")).toBe("*\n");
    const read = await app.request(`/api/terminal/ws%40rig/image/${path.basename(body.path)}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(read.status).toBe(200); expect(read.headers.get("content-type")).toBe("image/png");
  });
  it("a working folder it can't use (not writable, a foreign .gitignore, a link out) keeps the state folder, and says so", async () => {
    fs.mkdirSync(CWDS["ro@rig"]); fs.chmodSync(CWDS["ro@rig"], 0o500);
    fs.mkdirSync(path.join(CWDS["odd@rig"], ".openrig", "uploads"), { recursive: true }); fs.writeFileSync(path.join(CWDS["odd@rig"], ".openrig", "uploads", ".gitignore"), "!*.png\n");
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "openrig image out ")); fs.mkdirSync(path.join(CWDS["link@rig"], ".openrig"), { recursive: true }); fs.symlinkSync(out, path.join(CWDS["link@rig"], ".openrig", "uploads"));
    try {
      for (const seat of ["ro@rig", "odd@rig", "link@rig", "nocwd@rig"]) {
        const body = await (await save(seat)).json() as { path: string; where: string };
        expect([seat, body.where]).toEqual([seat, "state"]);
        expect(body.path.startsWith(path.join(HOME, "uploads"))).toBe(true);
      }
      expect(fs.readdirSync(out)).toEqual([]);   // nothing through the link
      // A linked .openrig itself: refused before anything is made in its target; and a linked-out uploads/ is never read through.
      const out2 = fs.mkdtempSync(path.join(os.tmpdir(), "openrig image out2 ")); const lk = path.join(WS, "lk2"); fs.mkdirSync(lk); fs.symlinkSync(out2, path.join(lk, ".openrig")); CWDS["lk2@rig"] = lk;
      expect(((await (await save("lk2@rig")).json()) as { where: string }).where).toBe("state");
      expect(fs.readdirSync(out2)).toEqual([]);
      const name = "pasted-20260101T120000-abc123.png"; fs.writeFileSync(path.join(out, name), Buffer.from([0x89, 0x50]));
      expect((await app.request(`/api/terminal/link%40rig/image/${name}`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
      fs.rmSync(out2, { recursive: true, force: true });
      expect(fs.readFileSync(path.join(CWDS["odd@rig"], ".openrig", "uploads", ".gitignore"), "utf8")).toBe("!*.png\n");   // never rewritten
    } finally { fs.chmodSync(CWDS["ro@rig"], 0o700); fs.rmSync(out, { recursive: true, force: true }); }
  });
});

describe("a picture for a paired machine whose Core is older, and the cross-machine guard in front of the route", () => {
  it("asks that machine first: an older Core (its image route types the path, and it has no read-back) is never sent the picture", async () => {
    const http = await import("node:http");
    const seen: string[] = [];
    const older = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      // 0.8.5 to the release before this: POST /image types at the prompt; GET /image/<name> doesn't exist.
      if (req.method === "POST") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, delivered: true, path: "/old/uploads/x.png" })); return; }
      res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "not_found" }));
    });
    await new Promise<void>((r) => older.listen(0, "127.0.0.1", () => r()));
    const port = (older.address() as { port: number }).port;
    fs.writeFileSync(path.join(HOME, "hosts.yaml"), `hosts:\n  - id: box-old\n    transport: http\n    url: http://127.0.0.1:${port}\n`);
    try {
      const r = await app.request(`/api/terminal/${encodeURIComponent("far@rig")}/image?host=box-old`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ data: PNG, type: false }) });
      expect(r.status).toBe(404);
      expect(((await r.json()) as { error: string }).error).toBe("image_route_unsupported");
      expect(seen.some((s) => s.startsWith("POST"))).toBe(false);   // nothing was sent to be typed
    } finally { older.close(); fs.rmSync(path.join(HOME, "hosts.yaml"), { force: true }); }
  });

  it("the ?host= guard lets the two picture routes reach their own handlers, and still refuses any other write to a remote host", async () => {
    const { hostReadThrough } = await import("../src/domain/hosts/read-through.js");
    const guarded = new Hono();
    guarded.use("/api/*", hostReadThrough());
    guarded.post("/api/terminal/:s/image", (c) => c.json({ reached: "image" }));
    guarded.get("/api/terminal/:s/image/:name", (c) => c.json({ reached: "read" }));
    guarded.post("/api/terminal/:s/other", (c) => c.json({ reached: "other" }));
    expect(await (await guarded.request("/api/terminal/x%40r/image?host=box-far", { method: "POST", body: "{}" })).json()).toEqual({ reached: "image" });
    expect(await (await guarded.request("/api/terminal/x%40r/image/pasted-20260101T120000-abc123.png?host=box-far")).json()).toEqual({ reached: "read" });
    const other = await guarded.request("/api/terminal/x%40r/other?host=box-far", { method: "POST", body: "{}" });
    expect(other.status).toBe(405);
    expect(((await other.json()) as { error: string }).error).toBe("cross_host_write_refused");
  });
});

describe("picture delivery remains truthful", () => {
  it("retains an unconfirmed post-dispatch paste and its saved path", async () => {
    alive = true; refuse = false; unconfirmed = true;
    try {
      const r = await post("dev@rig", PNG), out = await r.json() as { error: string; path: string; inputIssued: boolean };
      expect(r.status).toBe(409);
      expect(out.error).toBe("image_delivery_unconfirmed");
      expect(out.inputIssued).toBe(true);
      expect(fs.existsSync(out.path)).toBe(true);
    } finally { unconfirmed = false; }
  });
  it("treats an explicit local host as local for save and readback", async () => {
    alive = true; refuse = false;
    const r = await app.request("/api/terminal/dev%40rig/image?host=%20local%20", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ data: PNG, type: false }) });
    expect(r.status).toBe(200);
    const out = await r.json() as { path: string; saved: boolean }; expect(out.saved).toBe(true);
    const get = await app.request(`/api/terminal/dev%40rig/image/${path.basename(out.path)}?host=local`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(get.status).toBe(200);
  });
});
