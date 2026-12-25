// This machine's agent terminals: Talk (the default) or Full terminal. Studio reads Core's setting and changes it for anyone admitted where
// it makes changes; who changed it is who the request acts as here, never a name the page sends; Core's terminal token carries it.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { termModeInto } from "../web/places/agents/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

async function world(t, extra = {}) {
  const seen = []; let record = { mode: "talk", by: null, at: null };
  const core = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null, body });
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/api/terminal/mode" && req.method === "GET") return res.end(JSON.stringify({ ok: true, ...record }));
    if (req.url === "/api/terminal/mode" && req.method === "POST") { const b = JSON.parse(body); record = { mode: b.mode, by: b.by, at: "2026-12-25T08:00:00.000Z" }; return res.end(JSON.stringify({ ok: true, ...record })); }
    res.end("{}");
  });
  await new Promise((r) => core.listen(0, "127.0.0.1", r)); t.after(() => core.close());
  const cfg = { port: 0, daemon: `http://127.0.0.1:${core.address().port}`, bearer: "op-token", terminalBearer: "term-token", workspace: "W", lead: "team-lead@team",
    owner: { name: "Maya" }, person: "maya", writes: true, appsRoot: null, roots: {}, origins: [], paneGeometry: async () => null, sdkRuntime: null, ...extra };
  const h = await createHost(cfg, { boxChat: { handle: async () => [403, {}] } }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const get = async () => { const r = await fetch(`${origin}/api/studio/terminal/mode`); return { status: r.status, body: await r.json() }; };
  const set = async (body) => { const r = await fetch(`${origin}/api/studio/terminal/mode`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  return { get, set, seen };
}

test("reads Talk by default, and a change records who this request acts as (not a name the page sends), with Core's terminal token", async (t) => {
  const w = await world(t);
  assert.deepEqual((await w.get()).body, { ok: true, mode: "talk", by: null, at: null, canChange: true });
  const r = await w.set({ mode: "full", by: "someone-else" });
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, mode: "full", by: "maya", at: "2026-12-25T08:00:00.000Z", canChange: true });
  const post = w.seen.find((x) => x.method === "POST");
  assert.equal(post.auth, "Bearer term-token");
  assert.deepEqual(JSON.parse(post.body), { mode: "full", by: "maya" });
  assert.equal((await w.set({ mode: "open" })).status, 400);
});

test("a Studio that doesn't make changes reads the mode and can't change it", async (t) => {
  const w = await world(t, { writes: false });
  assert.equal((await w.get()).body.canChange, false);
  assert.equal((await w.set({ mode: "full" })).status, 403);
  assert.ok(!w.seen.some((x) => x.method === "POST"), "never reaches Core");
});

test("the Terminal tab's switch: Talk with Full terminal one click away; Full says who turned it on, with Back to Talk", async () => {
  const slot = fakeEl({ innerHTML: "" });
  let answer = { ok: true, mode: "talk", by: null, at: null, canChange: true };
  const posts = [];
  const ctx = { api: async (_u, o) => { if (o?.method === "POST") { posts.push(o.body); answer = { ok: true, mode: o.body.mode, by: "maya", at: "x", canChange: true }; } return answer; } };
  const signal = new AbortController().signal;
  await termModeInto(slot, ctx, signal);
  assert.match(slot.innerHTML, /<span>Talk<\/span> <button class="or-link" type="button" data-tmode="full">Full terminal<\/button>/);
  await slot.onclick({ target: { closest: () => ({ dataset: { tmode: "full" }, disabled: false }) } });
  assert.deepEqual(posts, [{ mode: "full" }], "only the mode goes: who is the server's to say");
  assert.match(slot.innerHTML, /Full terminal · turned on by maya<\/span> <button[^>]*data-tmode="talk">Back to Talk<\/button>/);
  // Where this Studio makes no changes: the mode, no button.
  const ro = fakeEl({ innerHTML: "" });
  await termModeInto(ro, { api: async () => ({ ok: true, mode: "talk", by: null, at: null, canChange: false }) }, signal);
  assert.doesNotMatch(ro.innerHTML, /data-tmode/);
});
