// An origin belongs to a worktree, even while its older page or connection is still alive.
// These checks use real listeners and kept state; browser acceptance also exercises live documents.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { previewGateway, previewKey } from "../server/preview-gateway.mjs";
import { registry } from "../server/previews.mjs";

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}
async function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "preview-origins-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entries = new Map();
  for (const id of ["app/a", "app/b", "app/c", "app/d", "app/e"]) {
    const worktree = path.join(dir, id.replace("/", "-"));
    fs.mkdirSync(worktree);
    entries.set(id, { id, project: "app", branch: id.split("/")[1], worktree });
  }
  const seeds = await Promise.all([freePort(), freePort()]);
  const slots = seeds.map((port) => ({ port, origin: `http://127.0.0.1:${port}` }));
  const key = previewKey(dir);
  const gateways = [];
  t.after(async () => { for (const g of gateways) await stop(g); });
  const make = (given = slots) => {
    const g = previewGateway({ slots: given, key, dataDir: dir, reg: { get: (id) => entries.get(id) }, live: async () => null });
    const servers = g.listen();
    const w = { g, servers };
    gateways.push(w);
    return w;
  };
  return { dir, entries, slots, make };
}
async function stop(w) {
  if (w.stopped) return;
  w.stopped = true;
  if (w.g.close) return w.g.close();
  await Promise.all(w.servers.map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); })));
}

test("opening more previews than the initial ports never reassigns an older origin", async (t) => {
  const w = await world(t), { g } = w.make();
  const seen = new Map();
  for (const id of w.entries.keys()) {
    const o = await g.openUrl(id);
    assert.ok(o.to, JSON.stringify(o));
    assert.ok(![...seen.values()].includes(o.origin), "each worktree gets an origin of its own");
    seen.set(id, o.origin);
  }
  for (const [id, origin] of seen) assert.equal((await g.openUrl(id)).origin, origin);
});

test("closing during a first open leaves no listener behind for the replacement Studio", async (t) => {
  const w = await world(t), first = w.make();
  const opening = first.g.openUrl("app/a");
  await first.g.close();
  const a = await opening;
  assert.equal(first.servers.length, 0);
  const next = w.make();
  assert.equal((await next.g.openUrl("app/a")).origin, a.origin);
});

test("a restart with reordered or fewer configured ports keeps both worktrees' actual origins", async (t) => {
  const w = await world(t), first = w.make();
  const a = await first.g.openUrl("app/a"), b = await first.g.openUrl("app/b");
  await stop(first);
  const next = w.make([w.slots[1]]);
  assert.equal((await next.g.openUrl("app/a")).origin, a.origin);
  assert.equal((await next.g.openUrl("app/b")).origin, b.origin);
  const c = await next.g.openUrl("app/c");
  assert.ok(![a.origin, b.origin].includes(c.origin));
});

test("removing a worktree retires its origin; a later preview never receives it", async (t) => {
  const w = await world(t), first = w.make();
  const a = await first.g.openUrl("app/a");
  w.entries.get("app/a").gone = true;
  fs.rmSync(w.entries.get("app/a").worktree, { recursive: true });
  const b = await first.g.openUrl("app/b"), c = await first.g.openUrl("app/c");
  assert.notEqual(b.origin, a.origin);
  assert.notEqual(c.origin, a.origin);
  await stop(first);
  const next = w.make();
  assert.notEqual((await next.g.openUrl("app/d")).origin, a.origin);
});

test("migration never gives an origin with unknown earlier live documents to a new preview", async (t) => {
  const w = await world(t);
  fs.writeFileSync(path.join(w.dir, "preview-slots.json"), JSON.stringify([{ id: "app/a", at: 1 }, { id: "app/b", at: 2 }]));
  const { g } = w.make();
  const old = w.slots.map((s) => s.origin);
  assert.ok(!old.includes((await g.openUrl("app/c")).origin), "old pool origins are retired, not recycled");
});

test("a removed or forgotten worktree's identity stays reserved when a folder returns", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "preview-identity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const worktree = path.join(dir, "app"); fs.mkdirSync(worktree);
  const found = { base: "app/main", project: "app", branch: "main", worktree, port: 3000 };
  let reg = registry(dir);
  assert.equal(reg.refresh([found])[0].id, "app/main");
  fs.rmSync(worktree, { recursive: true }); reg.refresh([]);
  fs.mkdirSync(worktree);
  const next = reg.refresh([found]).find(p => p.state === "running");
  assert.notEqual(next.id, "app/main", "a new worktree cannot inherit the removed preview's cookie namespace");
  assert.equal(reg.get("app/main").gone, true);
  assert.equal(reg.forget(next.id), true);
  reg = registry(dir);
  assert.equal(reg.get(next.id), null, "forgotten, with its identity still reserved on disk");
  const third = reg.refresh([found]).find(p => p.state === "running");
  assert.ok(![next.id, "app/main"].includes(third.id));
});

test("an unreadable ownership journal never becomes an empty pool", async (t) => {
  const w = await world(t);
  fs.writeFileSync(path.join(w.dir, "preview-origins.json"), "{broken");
  const { g } = w.make();
  assert.deepEqual(await g.openUrl("app/a"), { why: "origin_state" });
  assert.equal(fs.readFileSync(path.join(w.dir, "preview-origins.json"), "utf8"), "{broken");
});

test("a configured remote origin never moves between previews, including after reload and retirement", async (t) => {
  const w = await world(t), remote = "https://preview.example.test";
  const given = w.slots.map(s => ({ ...s, origins: [s.origin, "https://PREVIEW.example.test:443"] }));
  const first = w.make(given);
  assert.equal((await first.g.openUrl("app/a", "/", { from: "preview.example.test" })).origin, remote);
  assert.deepEqual(await first.g.openUrl("app/b", "/", { from: "preview.example.test" }), { why: "not_here" });
  await stop(first);
  w.entries.get("app/a").gone = true;
  const next = w.make([{ ...given[1], origins: [given[1].origin, remote] }]);
  assert.deepEqual(await next.g.openUrl("app/b", "/", { from: "preview.example.test" }), { why: "not_here" });
  assert.ok((await next.g.openUrl("app/b")).to, "B still works on its own loopback origin");
});

test("an occupied owned port is reported without moving its preview to a different origin", async (t) => {
  const w = await world(t), first = w.make();
  const a = await first.g.openUrl("app/a");
  const port = Number(new URL(a.origin).port);
  await stop(first);
  const other = net.createServer();
  await new Promise((r) => other.listen(port, "127.0.0.1", r));
  t.after(() => other.close());
  const next = w.make();
  assert.deepEqual(await next.g.openUrl("app/a"), { why: "port_busy" });
  assert.equal(next.g.slotOf("app/a").origin, a.origin, "ownership is unchanged while the port is busy");
  const b = await next.g.openUrl("app/b");
  assert.notEqual(b.origin, a.origin);
  await new Promise((r) => other.close(r));
  assert.equal((await next.g.openUrl("app/a")).origin, a.origin, "it reopens at its original port when free again");
});
