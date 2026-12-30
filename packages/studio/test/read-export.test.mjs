// Invented captures only. Real exported data never belongs in the repository or test logs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { readExport, serveReadExport } from "./fixtures/messy-queue/read-export.mjs";

async function fixture(t, entries) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "studio-capture-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const captures = [];
  for (const [i, x] of entries.entries()) {
    const body = Buffer.from(x.raw), bodyFile = `body-${i}.raw`;
    await fs.writeFile(path.join(dir, bodyFile), body, { mode: 0o600 });
    captures.push({ method: "GET", status: 200, contentType: "application/json; charset=utf-8", ...x, raw: undefined,
      bodyFile, bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") });
  }
  const file = path.join(dir, "manifest.json"), manifest = { schema: "studio.read-capture/v1", captureId: "invented", captures };
  await fs.writeFile(file, JSON.stringify(manifest), { mode: 0o600 });
  return { dir, file, manifest };
}
async function serve(t, f, opts = {}) {
  const s = await serveReadExport(f.file, opts);
  t.after(() => new Promise((resolve) => { s.server.closeAllConnections(); s.server.close(resolve); }));
  return s;
}
async function save(f) { await fs.writeFile(f.file, JSON.stringify(f.manifest)); }

test("captured response bytes, status and content type survive without cleaning the real-world mess", async (t) => {
  const raw = ' [ {"qitemId":"invented-🚀","state":"frozen","tags":["slice:orphan","workstream:x","workstream:y"],"humanQuestions":null}, null ]\n';
  const f = await fixture(t, [{ requestTarget: "/api/queue/list?sort=updated&compact=1&limit=2000&activeOnly=1", raw }]);
  const s = await serve(t, f), r = await fetch(s.origin + f.manifest.captures[0].requestTarget);
  assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "application/json; charset=utf-8");
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), Buffer.from(raw));
  assert.equal(s.server.address().address, "127.0.0.1");
  assert.equal(s.stats().bytesServed, Buffer.byteLength(raw));
});

test("only exact queries replay: another order, filter, sort, encoding or repeated parameter is an omission", async (t) => {
  const target = "/api/queue/list?sort=updated&compact=1&limit=2000&destinationSession=qa%40team";
  const f = await fixture(t, [{ requestTarget: target, raw: "[]" }]), missing = [], s = await serve(t, f, { onOmission: (x) => missing.push(x) });
  for (const q of [target.replace("sort=updated&compact=1", "compact=1&sort=updated"), target + "&activeOnly=1",
    target.replace("sort=updated", "sort=created"), target.replace("%40", "@"), target + "&limit=2000", "/api/queue/uncaptured"] ) {
    const r = await fetch(s.origin + q); assert.equal(r.status, 501); assert.equal((await r.json()).error, "query_not_captured");
  }
  assert.equal((await fetch(s.origin + target)).status, 200);
  assert.equal(s.stats().omitted, 6); assert.equal(missing.length, 6);
  assert.ok(!JSON.stringify(s.stats()).includes("qa%40team"), "aggregate evidence never contains request targets");
});

test("write methods are refused and never change or forward the captured data", async (t) => {
  const f = await fixture(t, [{ requestTarget: "/api/queue/real-shape", raw: '{"state":"pending"}' }]), s = await serve(t, f);
  const before = await fs.readFile(path.join(f.dir, "body-0.raw"));
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const r = await fetch(s.origin + "/api/mission-control/action", { method, body: '{"verb":"answer"}' });
    assert.equal(r.status, 405); assert.equal(r.headers.get("allow"), "GET"); assert.equal((await r.json()).error, "capture_read_only");
  }
  assert.deepEqual(await fs.readFile(path.join(f.dir, "body-0.raw")), before);
  assert.equal(s.stats().refusedWrites, 4); assert.equal(s.stats().matched, 0);
});

test("captured errors and malformed bodies remain captured errors and malformed bodies", async (t) => {
  const f = await fixture(t, [{ requestTarget: "/api/queue/missing", status: 404, raw: "null\n" },
    { requestTarget: "/api/rigs", status: 503, raw: "{broken" }]), s = await serve(t, f);
  for (const x of f.manifest.captures) {
    const r = await fetch(s.origin + x.requestTarget); assert.equal(r.status, x.status);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), await fs.readFile(path.join(f.dir, x.bodyFile)));
  }
});

test("ambiguous or corrupt captures fail before serving, without leaking response contents", async (t) => {
  for (const change of [f => f.manifest.captures.push(f.manifest.captures[0]), f => f.manifest.captures[0].bytes++,
    f => f.manifest.captures[0].sha256 = "0".repeat(64), f => f.manifest.captures[0].method = "POST"]) {
    const f = await fixture(t, [{ requestTarget: "/api/rigs", raw: '["private-canary-invented"]' }]);
    change(f); await save(f);
    await assert.rejects(readExport(f.file), e => !e.message.includes("private-canary-invented"));
  }
});

test("a capture file outside the fixture is refused", async (t) => {
  const f = await fixture(t, [{ requestTarget: "/api/rigs", raw: "[]" }]);
  f.manifest.captures[0].bodyFile = "../not-in-capture.raw"; await save(f);
  await assert.rejects(readExport(f.file), /Missing captured body|outside the fixture/);
});

test("a body changed after startup is unavailable, never a stale or synthesized success", async (t) => {
  const f = await fixture(t, [{ requestTarget: "/api/rigs", raw: "[]" }]), s = await serve(t, f);
  await fs.writeFile(path.join(f.dir, "body-0.raw"), "[1]");
  const r = await fetch(s.origin + "/api/rigs");
  assert.equal(r.status, 503); assert.equal((await r.json()).error, "capture_body_unavailable"); assert.equal(s.stats().invalidBodies, 1);
});
