// On the files' machine (A): a root this machine's Studio serves is saved and versioned through Studio's Files service
// reached on a real unix socket in a temp folder. Pins:
//   - the request Studio gets: Host 127.0.0.1, no Origin, JSON, an absolute path inside Studio's own root, baseMtime in
//     ms (Core's ISO expectedMtime converted), and the person (x-openrig-by) exactly as it came;
//   - Studio's status and body come back unchanged (200, 409, 404), and Core never writes the file itself;
//   - Core's path checks run first; a socket that's configured but unreachable is a failure, never a fallback to Core's
//     own write; a save that may have reached Studio is indeterminate;
//   - roots say writes / studioFiles / versioned per root; ordinary roots keep Core's write, have no versions, and refuse
//     a rev read; the setting unset is today's behaviour;
//   - Core's audit row for a delegated save: the actor and its recorded provenance, the person as a claim;
//   - end to end: the forwarding edge (B) -> this route (A) -> Studio Files.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filesRoutes } from "../src/routes/files.js";
import { FileWriteService } from "../src/domain/files/file-write-service.js";
import { StudioFilesClient, personFromBy, studioServedRoot } from "../src/domain/files/studio-files.js";
import { hostReadThrough } from "../src/domain/hosts/read-through.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import type { AllowlistRoot } from "../src/domain/files/path-safety.js";

interface StudioCall { method: string; url: string; headers: IncomingHttpHeaders; body: string }
type StudioReply = { status: number; body: string; type?: string } | "destroy";

const REV = "0123456789abcdef0123456789abcdef01234567";
const BY = '{"person":"pat"}';
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

let dir: string;
let sockDir: string;
let socketPath: string;
let studio: Server | null;
let calls: StudioCall[];
let rootsAnswer: () => StudioReply;
let reply: (call: StudioCall) => StudioReply;
let allowlist: AllowlistRoot[];
let writeService: FileWriteService;
let writingDir: string;
let notesDir: string;
let workDir: string;

async function startStudio(): Promise<void> {
  studio = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const call: StudioCall = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
    calls.push(call);
    const r = req.url === "/api/files/roots" ? rootsAnswer() : reply(call);
    if (r === "destroy") { req.socket.destroy(); return; }
    res.writeHead(r.status, { "Content-Type": r.type ?? "application/json" });
    res.end(r.body);
  });
  studio.listen(socketPath);
  await once(studio, "listening");
}

function app(opts: { studioFiles?: StudioFilesClient | null } = {}): Hono {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("filesAllowlist" as never, allowlist as never);
    c.set("fileWriteService" as never, writeService as never);
    c.set("studioFiles" as never, (opts.studioFiles === undefined ? new StudioFilesClient(socketPath) : opts.studioFiles) as never);
    await next();
  });
  a.route("/api/files", filesRoutes());
  return a;
}

const post = (a: Hono, body: unknown, headers: Record<string, string> = {}) =>
  a.request("/api/files/write", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const writes = () => calls.filter((c) => c.url === "/api/files/write");
const auditRows = () => {
  const file = join(dir, "audit.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>) : [];
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "fsd-"));
  // A short folder for the socket (unix socket paths are limited to about 100 bytes).
  sockDir = mkdtempSync(join(tmpdir().length > 60 ? "/tmp" : tmpdir(), "sf-"));
  socketPath = join(sockDir, "files.sock");
  writingDir = join(dir, "writing");
  notesDir = join(dir, "notes");
  workDir = join(dir, "work");
  for (const d of [writingDir, join(writingDir, "drafts"), notesDir, workDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(writingDir, "drafts", "chapter-1.md"), "# Chapter 1\n");
  writeFileSync(join(notesDir, "n.md"), "notes\n");
  writeFileSync(join(workDir, "w.md"), "work\n");
  allowlist = [
    { name: "writing", canonicalPath: realpathSync(writingDir) },
    { name: "notes", canonicalPath: realpathSync(notesDir) },
    { name: "work", canonicalPath: realpathSync(workDir) },
  ];
  writeService = new FileWriteService({ allowlist, auditFilePath: join(dir, "audit.jsonl") });
  calls = [];
  // Studio's spelling of its roots (as given on its command line), its versioned list naming writing only.
  rootsAnswer = () => ({ status: 200, body: JSON.stringify({ ok: true, roots: [writingDir, notesDir], versioned: [writingDir] }) });
  reply = (call) => call.url === "/api/files/write"
    ? { status: 200, body: JSON.stringify({ ok: true, mtime: 1797200000500, rev: REV }) }
    : { status: 404, body: '{"error":"unexpected"}' };
  studio = null;
  await startStudio();
});

afterEach(async () => {
  if (studio) { studio.closeAllConnections(); studio.close(); }
  rmSync(dir, { recursive: true, force: true });
  rmSync(sockDir, { recursive: true, force: true });
});

describe("a save to a root Studio serves goes through Studio Files", () => {
  it("Studio gets Host 127.0.0.1, no Origin, JSON, the absolute path, baseMtime from expectedMtime, and the person unchanged", async () => {
    const expectedMtime = "2026-12-16T01:23:45.678Z";
    const res = await post(app(), { root: "writing", path: "drafts/chapter-1.md", content: "# Chapter 1\n\nchanged words\n",
      expectedMtime, expectedContentHash: "ignored-by-studio" }, { "x-openrig-by": BY, Origin: "https://b.example" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(JSON.stringify({ ok: true, mtime: 1797200000500, rev: REV }));
    const [w] = writes();
    expect(w).toBeDefined();
    expect(w!.method).toBe("POST");
    expect(w!.headers.host).toBe("127.0.0.1");
    expect(w!.headers.origin).toBeUndefined();
    expect(w!.headers["content-type"]).toBe("application/json");
    expect(w!.headers["x-openrig-by"]).toBe(BY);
    expect(JSON.parse(w!.body)).toEqual({ path: join(writingDir, "drafts", "chapter-1.md"), content: "# Chapter 1\n\nchanged words\n",
      baseMtime: Date.parse(expectedMtime) });
    // Studio saves it; Core didn't write the file itself.
    expect(readFileSync(join(writingDir, "drafts", "chapter-1.md"), "utf8")).toBe("# Chapter 1\n");
  });

  it("baseMtime in ms is passed as given", async () => {
    await post(app(), { root: "writing", path: "drafts/chapter-1.md", content: "x", baseMtime: 1797200000123 }, { "x-openrig-by": BY });
    expect(JSON.parse(writes()[0]!.body).baseMtime).toBe(1797200000123);
  });

  it("Studio's conflict, gone and refusal answers come back unchanged", async () => {
    for (const r of [
      { status: 409, body: '{"ok":false,"conflict":true,"content":"their words\\n","mtime":1797200009999}' },
      { status: 404, body: '{"gone":true}' },
      { status: 415, body: '{"ok":false,"error":"not text"}', type: "application/json; charset=utf-8" },
    ]) {
      reply = () => r;
      const res = await post(app(), { root: "writing", path: "drafts/chapter-1.md", content: "x", baseMtime: 1 }, { "x-openrig-by": BY });
      expect(res.status).toBe(r.status);
      expect(res.headers.get("content-type")).toBe(r.type ?? "application/json");
      expect(await res.text()).toBe(r.body);
    }
    // No version was made, so Core records none.
    expect(auditRows()).toEqual([]);
  });

  it("a root Studio serves but doesn't version still saves through Studio", async () => {
    const res = await post(app(), { root: "notes", path: "n.md", content: "x", baseMtime: 1 }, { "x-openrig-by": BY });
    expect(res.status).toBe(200);
    expect(JSON.parse(writes()[0]!.body).path).toBe(join(notesDir, "n.md"));
  });

  it("Core's path checks run first: an escape is refused before Studio is asked anything", async () => {
    const res = await post(app(), { root: "writing", path: "../work/w.md", content: "x", baseMtime: 1 }, { "x-openrig-by": BY });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "path_escape" });
    expect(calls).toEqual([]);
  });

  it("a save needs its last-read mtime (baseMtime or expectedMtime) and someone named for it", async () => {
    const missing = await post(app(), { root: "writing", path: "drafts/chapter-1.md", content: "x" }, { "x-openrig-by": BY });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: "baseMtime_required" });
    const bad = await post(app(), { root: "writing", path: "drafts/chapter-1.md", content: "x", expectedMtime: "not a time" }, { "x-openrig-by": BY });
    expect(bad.status).toBe(400);
    const nobody = await post(app(), { root: "writing", path: "drafts/chapter-1.md", content: "x", baseMtime: 1 });
    expect(nobody.status).toBe(400);
    expect(await nobody.json()).toMatchObject({ error: "actor_required" });
    expect(writes()).toEqual([]);
  });

  it("Core's audit row: the person as the claimed actor, recorded as a claim, with Studio's rev", async () => {
    await post(app(), { root: "writing", path: "drafts/chapter-1.md", content: "x", baseMtime: 1 }, { "x-openrig-by": BY });
    expect(auditRows()).toEqual([expect.objectContaining({ actor: "pat", identity_provenance: "claimed:v1", by: BY,
      by_provenance: "claimed:v1", via: "studio-files", root: "writing", path: "drafts/chapter-1.md",
      absolutePath: join(writingDir, "drafts", "chapter-1.md"), rev: REV, newMtime: new Date(1797200000500).toISOString() })]);
  });

  it("a relayed save: the forwarder's transport actor records relay:v1, and the person stays a claim", async () => {
    await post(app(), { root: "writing", path: "drafts/chapter-1.md", content: "x", baseMtime: 1 },
      { "x-openrig-by": BY, "X-OpenRig-Session": "lead@lab", "X-OpenRig-Relay": "host-b", "X-OpenRig-Provenance": "transport:v1" });
    expect(auditRows()).toEqual([expect.objectContaining({ actor: "lead@lab", identity_provenance: "relay:v1", by: BY, by_provenance: "claimed:v1" })]);
    expect(writes()[0]!.headers["x-openrig-by"]).toBe(BY);
  });
});

describe("Studio Files configured but not answering: a failure, never a save around Studio's history", () => {
  it("unreachable before Studio's first answer: 503 studio_files_unavailable (not sent), the file untouched, no audit row, ordinary roots too", async () => {
    studio!.close();
    studio = null;
    rmSync(socketPath, { force: true });
    const a = app();
    for (const [root, p] of [["writing", "drafts/chapter-1.md"], ["work", "w.md"]] as const) {
      const target = join(root === "writing" ? writingDir : workDir, p);
      const before = readFileSync(target, "utf8");
      const res = await post(a, { root, path: p, content: "should not land", baseMtime: 1, expectedMtime: statSync(target).mtime.toISOString(),
        expectedContentHash: sha(before) }, { "x-openrig-by": BY });
      expect(res.status, root).toBe(503);
      expect(await res.json()).toMatchObject({ error: "studio_files_unavailable", outcome: "not_sent", socket: socketPath });
      expect(readFileSync(target, "utf8")).toBe(before);
    }
    expect(auditRows()).toEqual([]);
    // Reads, lists and raw bytes stay Core's own and keep working.
    expect((await a.request("/api/files/read?root=writing&path=drafts%2Fchapter-1.md")).status).toBe(200);
    expect((await a.request("/api/files/list?root=work&path=")).status).toBe(200);
  });

  it("Studio stops answering after its first answer: ordinary roots keep Core's save; Studio's roots fail and aren't sent", async () => {
    // One client for the daemon's life, as at startup: it keeps Studio's last good roots answer.
    const a = app({ studioFiles: new StudioFilesClient(socketPath) });
    expect((await a.request("/api/files/roots")).status).toBe(200);
    studio!.closeAllConnections();
    studio!.close();
    studio = null;
    rmSync(socketPath, { force: true });
    calls = [];

    const work = join(workDir, "w.md");
    const saved = await post(a, { root: "work", path: "w.md", content: "core saved\n", expectedMtime: statSync(work).mtime.toISOString(),
      expectedContentHash: sha(readFileSync(work)) }, { "x-openrig-by": BY });
    expect(saved.status).toBe(200);
    expect(readFileSync(work, "utf8")).toBe("core saved\n");

    const chapter = join(writingDir, "drafts", "chapter-1.md");
    for (const root of ["writing", "notes"] as const) {
      const p = root === "writing" ? "drafts/chapter-1.md" : "n.md";
      const res = await post(a, { root, path: p, content: "should not land", baseMtime: 1 }, { "x-openrig-by": BY });
      expect(res.status, root).toBe(503);
      expect(await res.json()).toMatchObject({ error: "studio_files_unavailable", outcome: "not_sent", socket: socketPath });
    }
    expect(readFileSync(chapter, "utf8")).toBe("# Chapter 1\n");
    expect(auditRows().map((r) => r.root)).toEqual(["work"]);

    expect(await (await a.request("/api/files/versions?root=work&path=w.md")).json()).toEqual({ store: null, versions: [] });
    expect((await a.request("/api/files/versions?root=writing&path=drafts%2Fchapter-1.md")).status).toBe(503);
    const roots = await (await a.request("/api/files/roots")).json() as { roots: Array<Record<string, unknown>>; studioFilesUnavailable?: string };
    expect(roots.roots.map((r) => [r.name, r.studioFiles, r.versioned])).toEqual([["writing", true, true], ["notes", true, false], ["work", false, false]]);
    expect(roots.studioFilesUnavailable).toContain(socketPath);
    expect(calls).toEqual([]);
  });

  it("a save that reached Studio but got no answer is indeterminate (502), never 'not saved'", async () => {
    reply = (call) => call.url === "/api/files/write" ? "destroy" : { status: 404, body: "{}" };
    const res = await post(app(), { root: "writing", path: "drafts/chapter-1.md", content: "x", baseMtime: 1 }, { "x-openrig-by": BY });
    expect(writes()).toHaveLength(1);
    expect(res.status).toBe(502);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ error: "studio_files_indeterminate", outcome: "indeterminate" });
    expect(String(body.message)).toMatch(/unknown/);
  });

  it("a roots answer Studio can't give (HTTP 500) is a failure too", async () => {
    rootsAnswer = () => ({ status: 500, body: "{}" });
    const res = await post(app(), { root: "writing", path: "drafts/chapter-1.md", content: "x", baseMtime: 1 }, { "x-openrig-by": BY });
    expect(res.status).toBe(503);
    expect(writes()).toEqual([]);
  });
});

describe("versions and earlier versions", () => {
  it("versions of a Studio root: Studio's answer unchanged, asked with the absolute path", async () => {
    const answer = '{"ok":true,"store":"git","versions":[{"rev":"aaaa","at":"2026-12-16T01:00:00Z","by":"pat","note":"saved in Studio"}]}';
    reply = () => ({ status: 200, body: answer });
    const res = await app().request("/api/files/versions?root=writing&path=drafts%2Fchapter-1.md");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(answer);
    const v = calls.find((c) => c.url.startsWith("/api/files/versions"))!;
    expect(v.method).toBe("GET");
    expect(new URL(v.url, "http://x").searchParams.get("path")).toBe(join(writingDir, "drafts", "chapter-1.md"));
    expect(v.headers.host).toBe("127.0.0.1");
  });

  it("an earlier version of a Studio root: Studio's answer unchanged (its 404 for an unknown rev too)", async () => {
    reply = (call) => new URL(call.url, "http://x").searchParams.get("rev") === REV
      ? { status: 200, body: `{"ok":true,"kind":"text","content":"older\\n","rev":"${REV}"}` }
      : { status: 404, body: '{"ok":false,"error":"rev not found"}' };
    const a = app();
    const old = await a.request(`/api/files/read?root=writing&path=drafts%2Fchapter-1.md&rev=${REV}`);
    expect(old.status).toBe(200);
    expect(await old.json()).toEqual({ ok: true, kind: "text", content: "older\n", rev: REV });
    const r = calls.find((c) => c.url.startsWith("/api/files/read"))!;
    expect(Object.fromEntries(new URL(r.url, "http://x").searchParams)).toEqual({ path: join(writingDir, "drafts", "chapter-1.md"), rev: REV });
    const unknown = await a.request(`/api/files/read?root=writing&path=drafts%2Fchapter-1.md&rev=${"f".repeat(40)}`);
    expect(unknown.status).toBe(404);
    // A read without a rev stays Core's own.
    const before = calls.length;
    const current = await a.request("/api/files/read?root=writing&path=drafts%2Fchapter-1.md");
    expect(await current.json()).toMatchObject({ content: "# Chapter 1\n" });
    expect(calls).toHaveLength(before);
  });

  it("an ordinary root has no versions and no earlier version to read", async () => {
    const a = app();
    const versions = await a.request("/api/files/versions?root=work&path=w.md");
    expect(versions.status).toBe(200);
    expect(await versions.json()).toEqual({ store: null, versions: [] });
    const rev = await a.request(`/api/files/read?root=work&path=w.md&rev=${REV}`);
    expect(rev.status).toBe(400);
    expect(await rev.json()).toMatchObject({ error: "not_versioned" });
    expect(calls.filter((c) => c.url !== "/api/files/roots")).toEqual([]);
  });
});

describe("roots say who saves each root", () => {
  it("Studio roots and ordinary roots, with Studio's versioned list", async () => {
    const res = await app().request("/api/files/roots");
    expect(await res.json()).toEqual({ roots: [
      { name: "writing", path: realpathSync(writingDir), writes: true, studioFiles: true, versioned: true },
      { name: "notes", path: realpathSync(notesDir), writes: true, studioFiles: true, versioned: false },
      { name: "work", path: realpathSync(workDir), writes: true, studioFiles: false, versioned: false },
    ] });
  });

  it("a roots answer with no versioned list: Studio roots unknown (null), ordinary roots false", async () => {
    rootsAnswer = () => ({ status: 200, body: JSON.stringify({ ok: true, roots: [writingDir] }) });
    const body = await (await app().request("/api/files/roots")).json() as { roots: Array<Record<string, unknown>> };
    expect(body.roots.map((r) => [r.name, r.studioFiles, r.versioned])).toEqual([["writing", true, null], ["notes", false, false], ["work", false, false]]);
  });

  it("Studio not answering since the daemon started: flags unknown (null), the roots still listed, the reason given", async () => {
    studio!.close();
    studio = null;
    rmSync(socketPath, { force: true });
    const body = await (await app().request("/api/files/roots")).json() as { roots: Array<Record<string, unknown>>; studioFilesUnavailable?: string };
    expect(body.roots.map((r) => [r.name, r.writes, r.studioFiles, r.versioned])).toEqual([
      ["writing", true, null, null], ["notes", true, null, null], ["work", true, null, null]]);
    expect(body.studioFilesUnavailable).toContain(socketPath);
  });

  it("the setting unset: every root is Core's own (writes, no Studio, not versioned) and Studio is never asked", async () => {
    const a = app({ studioFiles: null });
    const body = await (await a.request("/api/files/roots")).json() as { roots: Array<Record<string, unknown>> };
    expect(body.roots.map((r) => [r.name, r.writes, r.studioFiles, r.versioned])).toEqual([
      ["writing", true, false, false], ["notes", true, false, false], ["work", true, false, false]]);
    const target = join(writingDir, "drafts", "chapter-1.md");
    const res = await post(a, { root: "writing", path: "drafts/chapter-1.md", content: "core saved\n",
      expectedMtime: statSync(target).mtime.toISOString(), expectedContentHash: sha(readFileSync(target)), actor: "ui@lab" });
    expect(res.status).toBe(200);
    expect(readFileSync(target, "utf8")).toBe("core saved\n");
    expect(calls).toEqual([]);
  });
});

describe("an ordinary root keeps Core's own write with Studio Files configured", () => {
  it("Core's atomic write and its contract: expectedMtime and hash required, its answer shape, its audit row", async () => {
    const a = app();
    const target = join(workDir, "w.md");
    const noHash = await post(a, { root: "work", path: "w.md", content: "x", baseMtime: 1, actor: "ui@lab" });
    expect(noHash.status).toBe(400);
    expect(await noHash.json()).toMatchObject({ error: "expectedMtime_required" });
    const res = await post(a, { root: "work", path: "w.md", content: "new work\n", expectedMtime: statSync(target).mtime.toISOString(),
      expectedContentHash: sha(readFileSync(target)) }, { "x-openrig-by": BY });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ root: "work", path: "w.md", newContentHash: sha("new work\n") });
    expect(readFileSync(target, "utf8")).toBe("new work\n");
    expect(writes()).toEqual([]);
    // The person names the actor when nothing else does, as a claim.
    expect(auditRows()).toEqual([expect.objectContaining({ actor: "pat", identity_provenance: "claimed:v1", root: "work" })]);
  });
});

describe("helpers", () => {
  it("studioServedRoot matches by real path and reads the versioned list", () => {
    const root = allowlist[0]!;
    expect(studioServedRoot(root, { roots: [writingDir], versioned: [writingDir] })).toEqual({ studioRoot: writingDir, versioned: true });
    expect(studioServedRoot(root, { roots: [writingDir], versioned: null })).toEqual({ studioRoot: writingDir, versioned: null });
    expect(studioServedRoot(root, { roots: [notesDir], versioned: [] })).toBeNull();
    expect(studioServedRoot(root, { roots: ["relative/writing"], versioned: null })).toBeNull();
  });

  it("personFromBy reads one person or email, and nothing else", () => {
    expect(personFromBy(BY)).toBe("pat");
    expect(personFromBy('{"email":"pat@example.com"}')).toBe("pat@example.com");
    for (const bad of [undefined, "", "pat", '{"person":1}', '{"person":"a","email":"b"}', '{"other":"x"}', "[]",
      `{"person":"${"x".repeat(600)}"}`]) expect(personFromBy(bad), String(bad)).toBeNull();
  });
});

describe("end to end: the forwarding edge (B) -> this route (A) -> Studio Files", () => {
  let origin: ServerType;
  let forwarding: Hono;
  beforeEach(async () => {
    setSelfHostId("host-b");
    const filesHost = app();
    const port = await new Promise<number>((resolve) => { origin = serve({ fetch: filesHost.fetch, port: 0, hostname: "127.0.0.1" }, (i) => resolve(i.port)); });
    forwarding = new Hono();
    forwarding.use("*", async (c, next) => {
      (c.set.bind(c) as (k: string, v: unknown) => void)("hostRegistryLoader",
        () => ({ ok: true, registry: { hosts: [{ id: "host-a", transport: "http", url: `http://127.0.0.1:${port}` }] } }));
      await next();
    });
    forwarding.use("/api/*", hostReadThrough());
  });
  afterEach(() => { origin.close(); setSelfHostId(null); });

  it("a save on B becomes Studio's save on A, under the person, and Studio's answers come back", async () => {
    const roots = await (await forwarding.request("/api/files/roots?host=host-a")).json() as { roots: Array<Record<string, unknown>> };
    expect(roots.roots[0]).toMatchObject({ name: "writing", writes: true, studioFiles: true, versioned: true });
    const read = await (await forwarding.request("/api/files/read?root=writing&path=drafts%2Fchapter-1.md&host=host-a")).json() as { mtime: string };
    const res = await forwarding.request("/api/files/write?host=host-a", { method: "POST", headers: { "Content-Type": "application/json", "x-openrig-by": BY },
      body: JSON.stringify({ root: "writing", path: "drafts/chapter-1.md", content: "# Chapter 1\n\nwords from b\n", baseMtime: Date.parse(read.mtime) }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, mtime: 1797200000500, rev: REV });
    const w = writes()[0]!;
    expect(w.headers["x-openrig-by"]).toBe(BY);
    expect(w.headers.host).toBe("127.0.0.1");
    expect(JSON.parse(w.body)).toEqual({ path: join(writingDir, "drafts", "chapter-1.md"), content: "# Chapter 1\n\nwords from b\n",
      baseMtime: Date.parse(read.mtime) });
    expect(auditRows()).toEqual([expect.objectContaining({ actor: "pat", identity_provenance: "claimed:v1", by: BY })]);
    reply = () => ({ status: 409, body: '{"ok":false,"conflict":true,"content":"words on a\\n","mtime":1797200009999}' });
    const conflict = await forwarding.request("/api/files/write?host=host-a", { method: "POST", headers: { "Content-Type": "application/json", "x-openrig-by": BY },
      body: JSON.stringify({ root: "writing", path: "drafts/chapter-1.md", content: "stale", baseMtime: 1 }) });
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toBe('{"ok":false,"conflict":true,"content":"words on a\\n","mtime":1797200009999}');
  });
});

describe("a failed or invalid roots answer is a failure: a known Studio folder stays Studio's", () => {
  const coreFields = (file: string) => ({ expectedMtime: statSync(file).mtime.toISOString(), expectedContentHash: sha(readFileSync(file)) });
  for (const [label, bad] of [
    ["ok:false", { ok: false, roots: [] }],
    ["no ok", { roots: [] }],
    ["relative folders", { ok: true, roots: ["writing"] }],
    ["not strings", { ok: true, roots: [1, 2] }],
  ] as const) {
    it(`after a good answer, then ${label}: Studio's folder fails unsent, an ordinary root still saves`, async () => {
      const a = app({ studioFiles: new StudioFilesClient(socketPath) });
      expect((await a.request("/api/files/roots")).status).toBe(200);
      rootsAnswer = () => ({ status: 200, body: JSON.stringify(bad) });
      const chapter = join(writingDir, "drafts", "chapter-1.md");
      const before = readFileSync(chapter, "utf8");
      const res = await post(a, { root: "writing", path: "drafts/chapter-1.md", content: "x", baseMtime: 1, ...coreFields(chapter) }, { "x-openrig-by": BY });
      expect(res.status, label).toBe(503);
      expect(await res.json()).toMatchObject({ error: "studio_files_unavailable", outcome: "not_sent" });
      expect(readFileSync(chapter, "utf8")).toBe(before);
      expect(writes()).toEqual([]);
      const work = join(workDir, "w.md");
      expect((await post(a, { root: "work", path: "w.md", content: "saved\n", ...coreFields(work) }, { "x-openrig-by": BY })).status).toBe(200);
      expect(readFileSync(work, "utf8")).toBe("saved\n");
    });
  }

  it("a good answer that lists no folders is Studio's word: the folder is no longer Studio's", async () => {
    rootsAnswer = () => ({ status: 200, body: JSON.stringify({ ok: true, roots: [] }) });
    const chapter = join(writingDir, "drafts", "chapter-1.md");
    const res = await post(app(), { root: "writing", path: "drafts/chapter-1.md", content: "core saved\n", ...coreFields(chapter) }, { "x-openrig-by": BY });
    expect(res.status).toBe(200);
    expect(readFileSync(chapter, "utf8")).toBe("core saved\n");
    expect(writes()).toEqual([]);
  });
});

describe("a file inside Studio's folder is Studio's, whichever root reaches it", () => {
  const chapter = () => join(writingDir, "drafts", "chapter-1.md");
  const coreFields = (file: string) => ({ expectedMtime: statSync(file).mtime.toISOString(), expectedContentHash: sha(readFileSync(file)) });
  beforeEach(() => {
    // A parent root over Studio's folders, and a root nested inside Studio's Writing folder: both valid allowlist roots.
    allowlist = [...allowlist, { name: "parent", canonicalPath: realpathSync(dir) }, { name: "drafts", canonicalPath: realpathSync(join(writingDir, "drafts")) }];
    writeService = new FileWriteService({ allowlist, auditFilePath: join(dir, "audit.jsonl") });
  });

  it("through a parent root: Studio saves it, in Core's contract (request, conflict check and answer)", async () => {
    const before = readFileSync(chapter(), "utf8");
    const mtimeMs = statSync(chapter()).mtimeMs;
    const res = await post(app(), { root: "parent", path: "writing/drafts/chapter-1.md", content: "via the parent\n", ...coreFields(chapter()) }, { "x-openrig-by": BY });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ root: "parent", path: "writing/drafts/chapter-1.md", absolutePath: realpathSync(chapter()),
      newMtime: new Date(1797200000500).toISOString(), newContentHash: sha("via the parent\n"),
      byteCountDelta: Buffer.byteLength("via the parent\n") - Buffer.byteLength(before) });
    const [w] = writes();
    expect(JSON.parse(w!.body)).toEqual({ path: chapter(), content: "via the parent\n", baseMtime: mtimeMs });
    expect(w!.headers["x-openrig-by"]).toBe(BY);
    // Studio saved it (here, a stand-in that doesn't write); Core didn't write the file itself.
    expect(readFileSync(chapter(), "utf8")).toBe(before);
    expect(auditRows().at(-1)).toMatchObject({ via: "studio-files", root: "parent", path: "writing/drafts/chapter-1.md", rev: REV });
  });

  it("through a root nested inside Studio's folder: Studio saves it too", async () => {
    const res = await post(app(), { root: "drafts", path: "chapter-1.md", content: "via the nested root\n", ...coreFields(chapter()) }, { "x-openrig-by": BY });
    expect(res.status).toBe(200);
    expect(JSON.parse(writes()[0]!.body).path).toBe(chapter());
  });

  it("Core's conflict check first: a stale content hash is Core's 409, and Studio isn't asked", async () => {
    const res = await post(app(), { root: "parent", path: "writing/drafts/chapter-1.md", content: "x",
      expectedMtime: statSync(chapter()).mtime.toISOString(), expectedContentHash: sha("not what's there") }, { "x-openrig-by": BY });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "write_conflict", currentContentHash: sha(readFileSync(chapter())) });
    expect(writes()).toEqual([]);
  });

  it("Studio's conflict comes back in Core's shape", async () => {
    reply = () => ({ status: 409, body: '{"ok":false,"conflict":true,"content":"their words\\n","mtime":1797200009999}' });
    const res = await post(app(), { root: "parent", path: "writing/drafts/chapter-1.md", content: "x", ...coreFields(chapter()) }, { "x-openrig-by": BY });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "write_conflict", currentMtime: new Date(1797200009999).toISOString(), currentContentHash: sha("their words\n") });
  });

  it("a file the parent root reaches outside Studio's folders stays Core's", async () => {
    const work = join(workDir, "w.md");
    const res = await post(app(), { root: "parent", path: "work/w.md", content: "core saved\n", ...coreFields(work) }, { "x-openrig-by": BY });
    expect(res.status).toBe(200);
    expect(readFileSync(work, "utf8")).toBe("core saved\n");
    expect(writes()).toEqual([]);
  });

  it("history follows the file: versions through the parent root are Studio's", async () => {
    reply = () => ({ status: 200, body: '{"ok":true,"store":"git","versions":[]}' });
    const res = await app().request("/api/files/versions?root=parent&path=writing%2Fdrafts%2Fchapter-1.md");
    expect(await res.json()).toEqual({ ok: true, store: "git", versions: [] });
    const v = calls.find((c) => c.url.startsWith("/api/files/versions"))!;
    expect(new URL(v.url, "http://x").searchParams.get("path")).toBe(chapter());
  });

  it("roots still say which contract each root uses: neither the parent nor the nested root is Studio's own", async () => {
    const body = await (await app().request("/api/files/roots")).json() as { roots: Array<Record<string, unknown>> };
    expect(body.roots.filter((r) => r.name === "parent" || r.name === "drafts").map((r) => [r.name, r.studioFiles])).toEqual([["parent", false], ["drafts", false]]);
  });
});
