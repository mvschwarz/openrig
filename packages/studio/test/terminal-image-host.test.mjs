// Studio's picture proxy (server/host.mjs, POST /api/studio/agents/<seat>/terminal-image): Core's answer becomes the person's words.
// A picture Core wrote but couldn't type at the prompt says where it was saved, in `why` (the field the page's API reader keeps), never
// "didn't reach"; a delivered one answers delivered with its path.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

const AGENTS = [{ key: "agent-aaa", seat: "team-lead@team", name: "Lead", runtime: "claude-code", available: true, conversation: "c1", state: "running" }];
const chat = { handle: async (req, verb) => (req.viewer?.owner && verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [403, {}]) };

async function serve(t, core) {
  const fetchImpl = async (url, init) => (String(url).endsWith("/image") ? core(url, init) : fetch(url, init));
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "W", lead: "team-lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {},
    origins: [], terminalWs: true };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  return async () => {
    const r = await fetch(`${origin}/api/studio/agents/team-lead%40team/terminal-image`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ data: "iVBORw==" }) });
    return { status: r.status, body: await r.json() };
  };
}

test("a picture written but not typed says where it was saved, in why", async (t) => {
  const send = await serve(t, async () => new Response(JSON.stringify({ error: "image_not_delivered", reason: "input_guard_refused", path: "/home/me/.openrig/uploads/team-lead@team/pasted-1.png" }), { status: 409, headers: { "content-type": "application/json" } }));
  const r = await send();
  assert.equal(r.status, 409);
  assert.match(r.body.why, /saved on .*'s machine but couldn't be typed at its prompt: \/home\/me\/\.openrig\/uploads\/team-lead@team\/pasted-1\.png$/);
  assert.doesNotMatch(r.body.why, /didn't reach/);
});

test("a delivered picture answers delivered with its path; a refused type of file says which types go", async (t) => {
  let answer = { status: 200, body: { ok: true, delivered: true, path: "/p/pasted-2.png" } };
  const send = await serve(t, async () => new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } }));
  assert.deepEqual((await send()).body, { delivered: true, path: "/p/pasted-2.png" });
  answer = { status: 400, body: { error: "image_not_supported" } };
  assert.equal((await send()).body.why, "Only PNG, JPEG, GIF and WebP pictures can be sent.");
});
