// An app's agent (the app skills contract): the host passes a pick to Core's app-agents route with the owner's token and the person who
// picked (attribution only), lists each app's agent from Core's record, and clears it when the app is archived. Anything else is refused
// before Core is asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {createHost} from '../server/host.mjs';
import { pickable, PWORDS } from '../web/places/apps/agent-pick.mjs';

async function core(t, answers) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
      const a = answers[req.url] ?? { status: 404, body: { error: 'not_found' } };
      res.writeHead(a.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(a.body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  return { url: 'http://127.0.0.1:' + server.address().port, seen };
}
async function world(t, daemon, extra = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'app-agent-')); t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const cfg = { port: 0, daemon, bearer: 'synthetic-owner', owner: { name: 'QA person' }, lead: 'lead@qa', customer: 'owner@qa', writes: true, origins: [], roots: {}, dataDir: data,
    apps: [{ id: 'sketch', name: 'Sketch', skills: true }], ...extra };
  const h = await createHost(cfg); const server = http.createServer(h); await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  cfg.port = server.address().port; const origin = 'http://127.0.0.1:' + cfg.port;
  return { get: (p) => fetch(origin + p), post: (p, body, headers = { Origin: origin }) => fetch(origin + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }) };
}
const moved = { ok: true, removedFrom: { seat: 'old@studio', runtime: 'claude-code' }, givenTo: { seat: 'cx@studio', runtime: 'codex' }, skills: ['drawing-in-sketch'] };

test('a pick goes to Core as exactly { seat, by } with the owner\'s token, and what moved comes back', async (t) => {
  const c = await core(t, { '/api/studio/app-agents/sketch': { status: 200, body: moved } });
  const w = await world(t, c.url);
  const r = await w.post('/api/studio/apps/sketch/agent', { seat: 'cx@studio' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, seat: 'cx@studio', removedFrom: 'old@studio', givenTo: 'cx@studio', givenRuntime: 'codex', givenLive: false, removedDisk: true, givenDisk: true, skills: ['drawing-in-sketch'], notGiven: [] });
  const sent = c.seen.find((x) => x.path === '/api/studio/app-agents/sketch');
  assert.equal(sent.method, 'POST'); assert.equal(sent.authorization, 'Bearer synthetic-owner');
  assert.deepEqual(Object.keys(sent.body), ['seat', 'by']); assert.equal(sent.body.seat, 'cx@studio'); assert.equal(typeof sent.body.by, 'string');
});

test('a skill the agent couldn\'t take comes back as notGiven, with why, for the pick\'s line', async (t) => {
  const c = await core(t, { '/api/studio/app-agents/sketch': { status: 200, body: { ...moved, refused: [{ path: 'skills/queue-handoff', why: "a skill with this name is already this agent's" },
    { path: '../x', why: "not a path inside the app's folder" }] } } });
  const w = await world(t, c.url);
  const r = await (await w.post('/api/studio/apps/sketch/agent', { seat: 'cx@studio' })).json();
  assert.deepEqual(r.notGiven, [{ skill: 'queue-handoff', kind: 'clash' }], "the app's own path mistakes aren't the person's");
});

test('no agent is { seat: null }; Core\'s refusal comes back in its words', async (t) => {
  const c = await core(t, { '/api/studio/app-agents/sketch': { status: 404, body: { error: 'seat_not_found', message: 'no OpenRig seat has the session gone@studio' } } });
  const w = await world(t, c.url);
  const r = await w.post('/api/studio/apps/sketch/agent', { seat: 'gone@studio' });
  assert.equal(r.status, 404); assert.equal((await r.json()).why, 'no OpenRig seat has the session gone@studio');
  await w.post('/api/studio/apps/sketch/agent', { seat: null });
  assert.equal(c.seen.at(-1).body.seat, null);
});

test('refused before Core: another shape, a seat that isn\'t one, an app not here, another page, a Studio that makes no changes', async (t) => {
  const c = await core(t, {});
  const w = await world(t, c.url);
  for (const body of [{}, { seat: 5 }, { seat: 'no-at-sign' }, { seat: 'a@b', by: 'me' }]) assert.equal((await w.post('/api/studio/apps/sketch/agent', body)).status, 400, JSON.stringify(body));
  assert.equal((await w.post('/api/studio/apps/other/agent', { seat: 'a@b' })).status, 404);
  assert.ok((await w.post('/api/studio/apps/sketch/agent', { seat: 'a@b' }, { Origin: 'https://elsewhere.example' })).status >= 400);
  const ro = await world(t, c.url, { writes: false });
  assert.equal((await ro.post('/api/studio/apps/sketch/agent', { seat: 'a@b' })).status, 403);
  assert.equal(c.seen.filter((x) => x.path.startsWith('/api/studio/app-agents/')).length, 0);
});

test('the apps list takes each app\'s agent from Core\'s record, and says the app ships a skill', async (t) => {
  const c = await core(t, { '/api/studio/app-agents': { status: 200, body: { agents: [{ app: 'sketch', seat: 'cx@studio', runtime: 'codex' }] } } });
  const w = await world(t, c.url);
  const sketch = (await (await w.get('/api/studio/apps')).json()).apps.find((a) => a.id === 'sketch');
  assert.equal(sketch.by, 'cx@studio'); assert.equal(sketch.skills, true);
});

test('archiving an app clears its agent in Core (no agent, no skill)', async (t) => {
  const c = await core(t, { '/api/studio/app-agents/sketch': { status: 200, body: { ok: true, removedFrom: { seat: 'cx@studio' }, givenTo: null, skills: [] } } });
  const w = await world(t, c.url);
  assert.equal((await w.post('/api/studio/apps/sketch/archive', {})).status, 200);
  const sent = c.seen.find((x) => x.path === '/api/studio/app-agents/sketch');
  assert.equal(sent?.body?.seat, null);
});

test('the pick offers only Claude Code and Codex agents; the step says what it does in its own words', () => {
  assert.equal(pickable(null), null);
  assert.deepEqual(pickable({ agents: [
    { id: 'rosa@studio', name: 'rosa', app: 'claude-code' }, { id: 'cx@studio', name: 'cx', about: { runtime: 'codex' } },
    { id: 'chat@studio', app: 'chatgpt' }, { id: 'nohost', app: 'codex' }] }),
  [{ id: 'rosa@studio', name: 'rosa', kind: 'Claude Code' }, { id: 'cx@studio', name: 'cx', kind: 'Codex' }]);
  assert.equal(PWORDS.title('Sketch'), 'Which agent works with Sketch?');
  assert.equal(PWORDS.disclose('Sketch', ''), 'Sketch gives the agent you choose its skill: how to use Sketch, including scripts that run on this computer.');
  assert.equal(PWORDS.switched('cx', 'Sketch', 'rosa'), "cx works with Sketch now. Removed Sketch's skill from rosa.");
  assert.equal(PWORDS.unpicked('Sketch', 'cx'), "Removed Sketch's skill from cx.");
});

test("a name ending in s takes only an apostrophe in the step's lines; any other name takes 's", () => {
  assert.equal(PWORDS.unpicked('Northside deliveries', 'cx'), "Removed Northside deliveries' skill from cx.");
  assert.equal(PWORDS.nextStart('cx', 'Sketch'), "cx gets Sketch's skill when it next starts.");
  assert.equal(PWORDS.clash('cx', 'Orders', 'filing'), "cx didn't get Orders' filing skill: it already has one called filing.");
});

test("while the skill moves, the step says so", () => {
  assert.equal(PWORDS.giving('Advisor', 'Sketch'), "Giving Advisor Sketch's skill…");
  assert.equal(PWORDS.removing('Northside deliveries'), "Removing Northside deliveries' skill…");
});

test('an archive whose agent clear Core didn\'t take still archives, and says the clear is owed', async (t) => {
  const c = await core(t, { '/api/studio/app-agents/sketch': { status: 503, body: { error: 'unavailable' } } });
  const w = await world(t, c.url);
  const r = await w.post('/api/studio/apps/sketch/archive', {});
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, archived: true, agentCleared: false });
  const ok = await core(t, { '/api/studio/app-agents/sketch': { status: 200, body: { ok: true, removedFrom: null, givenTo: null, skills: [] } } });
  const w2 = await world(t, ok.url);
  assert.deepEqual(await (await w2.post('/api/studio/apps/sketch/archive', {})).json(), { ok: true, archived: true }, 'a clear that went through says nothing more');
  const src = fs.readFileSync(new URL('../web/places/apps/index.mjs', import.meta.url), 'utf8');
  assert.match(src, /r\.agentCleared === false \? AWORDS\.archivedAgentUnconfirmed/);
  // Core may have cleared it before its answer was lost: the line says what Studio knows, never that the skill is still there.
  const { AWORDS } = await import('../web/places/apps/index.mjs');
  assert.equal(AWORDS.archivedAgentUnconfirmed, "Moved to Archived. Studio couldn't confirm the agent was cleared. Choose Change to check it.");
});

test('a pick whose skills folder couldn\'t be changed says so: the disk result comes back beside the move', async (t) => {
  const c = await core(t, { '/api/studio/app-agents/sketch': { status: 200, body: { ok: true,
    removedFrom: { seat: 'old@studio', runtime: 'claude-code', disk: { ok: false, errors: ['x'] } }, givenTo: { seat: 'cx@studio', runtime: 'codex', disk: { ok: true }, live: true }, skills: [] } } });
  const w = await world(t, c.url);
  const r = await (await w.post('/api/studio/apps/sketch/agent', { seat: 'cx@studio' })).json();
  assert.equal(r.removedDisk, false); assert.equal(r.givenDisk, true);
  assert.equal(PWORDS.diskNotTaken('Sketch', 'rosa'), "Sketch's skill couldn't be taken from rosa: its skills folder couldn't be changed.");
  // A failed update can leave an earlier copy in place: the line says the update failed, never that the agent has no skill.
  assert.equal(PWORDS.diskNotGiven('cx', 'Sketch'), "cx works with Sketch now, but its skill couldn't be updated. Check its skills folder, then try again.");
});

test('the pick step: Close works while the agents load, a closed step stays closed, and only No agent clears', () => {
  const src = fs.readFileSync(new URL('../web/places/apps/agent-pick.mjs', import.meta.url), 'utf8');
  const beforeRoster = src.slice(0, src.indexOf('await ctx.api("/api/studio/agents"'));
  assert.match(beforeRoster, /slot\.querySelector\("\[data-app-pick-close\]"\)\?\.addEventListener\("click", close\);/, 'Close is wired before the read');
  assert.match(src, /if \(signal\.aborted \|\| !mine\(\)\) return;/, "a closed step, or one another step replaced, stays as it is");
  assert.match(src, /slot\.querySelector\("button\[data-app-pick-none\]"\)\?\.addEventListener\("click", \(\) => pick\(null\)\);/);
  assert.doesNotMatch(src, /slot\.querySelector\("\[data-app-pick-none\]"\)\?\.addEventListener/);
});

test('a Studio that makes no changes still archives in itself, leaves the agent unchanged, and never asks Core to clear it', async (t) => {
  const c = await core(t, { '/api/studio/app-agents/sketch': { status: 200, body: { ok: true, removedFrom: null, givenTo: null, skills: [] } } });
  const ro = await world(t, c.url, { writes: false });
  const r = await ro.post('/api/studio/apps/sketch/archive', {});
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, archived: true, agentUnchanged: true });
  assert.equal(c.seen.filter((x) => x.path.startsWith('/api/studio/app-agents/')).length, 0, 'no clear asked of Core');
  assert.equal((await (await ro.get('/api/studio/apps')).json()).apps.find((a) => a.id === 'sketch').archived, true, 'archived in this Studio');
  assert.deepEqual(await (await ro.post('/api/studio/apps/sketch/restore', {})).json(), { ok: true, archived: false }, 'Restore as before');
  const { AWORDS } = await import('../web/places/apps/index.mjs');
  assert.equal(AWORDS.archivedAgentUnchanged, "Moved to Archived in this Studio. Its agent was left unchanged, because this Studio can't change Core.");
  const page = fs.readFileSync(new URL('../web/places/apps/index.mjs', import.meta.url), 'utf8');
  assert.match(page, /r\.agentUnchanged === true \? AWORDS\.archivedAgentUnchanged/);
  const rw = await world(t, c.url);
  assert.equal((await rw.post('/api/studio/apps/sketch/archive', {})).status, 200);
  assert.equal((await rw.post('/api/studio/apps/sketch/restore', {})).status, 200);
});

test("an apps list whose agent record couldn't be read says so, and the header shows it as not known", async (t) => {
  const down = await core(t, { '/api/studio/app-agents': { status: 503, body: { error: 'unavailable' } } });
  const w = await world(t, down.url);
  assert.equal((await (await w.get('/api/studio/apps')).json()).apps.find((a) => a.id === 'sketch').agentUnread, true);
  const up = await core(t, { '/api/studio/app-agents': { status: 200, body: { agents: [] } } });
  const w2 = await world(t, up.url);
  assert.equal((await (await w2.get('/api/studio/apps')).json()).apps.find((a) => a.id === 'sketch').agentUnread, undefined);
  assert.equal(PWORDS.unknown, 'not known just now');
  const src = fs.readFileSync(new URL('../web/places/apps/agent-pick.mjs', import.meta.url), 'utf8');
  assert.match(src, /a\.agentUnread === true \? PWORDS\.unknown : a\.by \? name : PWORDS\.none/);
  assert.match(src, /const current = a\.agentUnread === true \? null : a\.by;/, 'an unread record marks no agent as current');
  const page = fs.readFileSync(new URL('../web/places/apps/index.mjs', import.meta.url), 'utf8');
  assert.match(page, /if \(a\.archived && a\.by\) \{ ARCH_LINE\.set\(a\.id, said\); redrawApp\(\); return; \}/, 'an unconfirmed clear redraws from the record too');
});

test('the pick step: No agent is there whenever the app has an agent, and choosing the current agent again retries its skills', () => {
  const src = fs.readFileSync(new URL('../web/places/apps/agent-pick.mjs', import.meta.url), 'utf8');
  assert.match(src, /list\.length \|\| clearable \? html`<ul class="ap-pick-list"/, "an empty roster still offers No agent for an existing agent");
  assert.match(src, /const clearable = !!current \|\| a\.agentUnread === true;/);
  assert.match(src, /if \(seat === current && opts\.talk\) \{ close\(\); opts\.done\(seat, ""\); return; \}/, 'only Talk to skips the request');
  assert.doesNotMatch(src, /if \(seat === a\.by\) \{ close\(\);/);
});

test("after an archive's line is drawn, the keyboard goes to the visible … menu that runs Archive, not the row's hidden button", () => {
  const css = fs.readFileSync(new URL('../web/shell/studio.css', import.meta.url), 'utf8');
  assert.match(css, /\.ap-actions #archbtn\{display:none\}/, "the row's button is hidden at every width");
  const page = fs.readFileSync(new URL('../web/places/apps/index.mjs', import.meta.url), 'utf8');
  const after = page.slice(page.indexOf('draw(archive?.state === "unknown", archLine);'), page.indexOf('recheck.onclick'));
  assert.match(after, /if \(archLine\) \/\*\* @type \{HTMLElement \| null\} \*\/ \(el\.querySelector\("\.ap-more summary"\)\)\?\.focus\(\);/);
  assert.doesNotMatch(after, /btn\.focus\(\)/);
});

// The phone's menu says an unread agent as the header does: not known just now, and Change.
test("the phone menu gives an agent that isn't known just now the header's words", () => {
  const src = fs.readFileSync(new URL("../web/places/apps/index.mjs", import.meta.url), "utf8");
  assert.match(src, /data-app-agent-menu>\$\{a\.agentUnread === true \? `\$\{PWORDS\.agent\} \$\{PWORDS\.unknown\} · \$\{PWORDS\.change\}` : a\.by \?/);
});
