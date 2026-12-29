// Settings on this computer, the cases a person can meet beyond a plain change: Core can't be read before a change (said, nothing
// written); a change that gets no answer and can't be read again (said honestly, never "shown as OpenRig reads it now"); a machine's
// feed key with capitals (offered and accepted alike); a setting a profile manages (says so, with the profile's own reason; still the
// person's to change); who made the change (named to Core); an unset Yes/No or choice (nothing picked for the person); and a setting that
// decides who can reach this computer (when it takes effect and how to put it back, beside Save; no extra step). Through the host's real route, to a fake Core shaped as Core's routes answer. Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { entryOf, editable } from "../server/places/settings.mjs";
import { pageTpl, inputTpl } from "../web/places/settings/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-bearer-test", workspace: "Bench", lead: null, customer: null, owner: { name: "Ada" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
const FEED = "feed.subscriptions.Far-Box.enabled";
function fakeCore() {
  const state = { "ui.timezone": "America/Los_Angeles", [FEED]: true, "daemon.allowed_hosts": "" };
  const calls = [], plan = { viewFails: new Set(), postThrows: false };
  let views = 0;
  const base = { group: "general", defaultKnown: true, visibility: "shown", reason: null, scope: "x", application: "x", appliesAt: "unknown" };
  const view = () => ({ observedAt: "2026-01-01T10:00:00.000Z", sources: [], exclusions: [], readOnly: true, entries: [
    { ...base, key: "ui.timezone", value: state["ui.timezone"], defaultValue: null, source: "file", writeRoute: true, type: "string" },
    { ...base, key: FEED, value: state[FEED], defaultValue: true, source: "file", writeRoute: true, type: "boolean" },
    { ...base, key: "daemon.allowed_hosts", value: state["daemon.allowed_hosts"], defaultValue: "", source: "default", writeRoute: true, type: "string",
      managed: { profile: "team-box", reason: "The profile decides which addresses reach this machine." } },
  ] });
  const fetchImpl = async (u, init = {}) => {
    const url = new URL(String(u)), p = url.pathname + url.search, method = init.method ?? "GET";
    calls.push([method, p, init.body ? JSON.parse(init.body) : null, init.headers ?? {}]);
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && p === "/api/config?view=browser") return plan.viewFails.has(++views) ? new Response("{}", { status: 503 }) : reply(200, view());
    const m = /^\/api\/config\/([A-Za-z0-9_.-]+)$/.exec(url.pathname);
    if (m && method === "POST") {
      state[m[1]] = m[1] === FEED ? JSON.parse(init.body).value === "true" : JSON.parse(init.body).value;
      if (plan.postThrows) throw new TypeError("fetch failed");   // saved, and the answer never came back
      return reply(200, { ok: true, key: m[1], resolved: { value: state[m[1]], source: "file" } });
    }
    return reply(404, {});
  };
  return { state, calls, plan, fetchImpl };
}
async function serve(t, core, over = {}) {
  const cfg = { ...CFG, ...over };
  const h = await createHost(cfg, { fetchImpl: core.fetchImpl, boxChat: { handle: async () => [200, { groups: [] }] } });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port; const base = `http://127.0.0.1:${cfg.port}`;
  return { post: (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) }),
    get: (p) => fetch(base + p) };
}
const writes = (core) => core.calls.filter(([m]) => m !== "GET");

test("Core's settings can't be read before a change: said as unread, and nothing is written", async (t) => {
  const core = fakeCore(); core.plan.viewFails.add(1);
  const s = await serve(t, core);
  const r = await s.post("/api/places/settings/set", { key: "ui.timezone", value: "Europe/Berlin" });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).why, "The settings couldn't be read just now.", "not 'That setting can't be changed here.'");
  assert.deepEqual(writes(core), []);
});

test("a change with no answer, and the setting can't be read again: said as not known, never as shown now", async (t) => {
  const core = fakeCore(); core.plan.postThrows = true; core.plan.viewFails.add(2);
  const s = await serve(t, core);
  const b = await (await s.post("/api/places/settings/set", { key: "ui.timezone", value: "Europe/Berlin" })).json();
  assert.equal(b.ok, false); assert.equal(b.unread, true); assert.equal(b.entry, undefined);
  assert.doesNotMatch(String(b.why), /shown as OpenRig reads it now/);
  assert.equal(b.why, "OpenRig didn't confirm the change, and the setting couldn't be read again. Reload to see whether it changed.");
});

test("a change with no answer that reads again: said as unconfirmed, with the setting as Core reads it now", async (t) => {
  const core = fakeCore(); core.plan.postThrows = true;
  const s = await serve(t, core);
  const b = await (await s.post("/api/places/settings/set", { key: "ui.timezone", value: "Europe/Berlin" })).json();
  assert.equal(b.ok, false); assert.equal(b.entry.value, "Europe/Berlin");
  assert.equal(b.why, "OpenRig didn't confirm the change. The setting is shown as OpenRig reads it now.");
});

test("a machine's feed setting with capitals in its name changes like any other", async (t) => {
  const core = fakeCore(), s = await serve(t, core);
  const r = await s.post("/api/places/settings/set", { key: FEED, value: "false" });
  assert.equal(r.status, 200, "not refused as 'That isn't a setting and a value.'");
  assert.equal((await r.json()).entry.value, false);
  assert.deepEqual(writes(core).map(([m, p, b]) => [m, p, b]), [["POST", `/api/config/${FEED}`, { value: "false" }]]);
});

test("a setting a profile manages: says so with the profile's reason, and still changes here", async (t) => {
  const core = fakeCore(), s = await serve(t, core);
  const d = await (await s.get("/api/places/settings/")).json();
  const e = d.groups.flatMap((g) => g.entries).find((x) => x.key === "daemon.allowed_hosts");
  assert.deepEqual(e.managed, { profile: "team-box", reason: "The profile decides which addresses reach this machine." });
  assert.deepEqual(e.edit, { type: "string" }, "Change stays: a note, never a refusal");
  const r = await s.post("/api/places/settings/set", { key: "daemon.allowed_hosts", value: "example.test" });
  assert.equal(r.status, 200); assert.equal((await r.json()).ok, true);
  assert.equal(editable({ writeRoute: true, visibility: "shown", source: "file", managed: { profile: "p", reason: null } }), true);
  const page = toHtml(pageTpl({ ok: true, groups: [{ id: "general", entries: [e] }] }, "Bench", "", () => {}, { can: true }));
  assert.match(page, /The team-box profile sets this\. The profile decides which addresses reach this machine\./);
  assert.match(page, /data-setting-edit/);
  // A profile whose name or reason Core withheld: said without them.
  const bare = entryOf({ key: "ui.x", value: 1, source: "file", visibility: "shown", writeRoute: true, managed: { profile: null, reason: null } });
  assert.match(toHtml(pageTpl({ ok: true, groups: [{ id: "general", entries: [bare] }] }, "Bench", "", () => {}, { can: true })), /A profile that manages this machine sets this\./);
});

test("a change names who made it to Core (x-openrig-by), and nobody when this Studio doesn't know", async (t) => {
  const core = fakeCore(), s = await serve(t, core, { person: "ada" });
  await s.post("/api/places/settings/set", { key: "ui.timezone", value: "Europe/Berlin" });
  const [, , , headers] = writes(core)[0];
  assert.equal(headers["x-openrig-by"], JSON.stringify({ person: "ada" }));
  const core2 = fakeCore(), s2 = await serve(t, core2);
  await s2.post("/api/places/settings/set", { key: "ui.timezone", value: "Europe/Berlin" });
  assert.equal(writes(core2)[0][3]["x-openrig-by"], undefined);
});

test("the place names the verified e-mail when no person is known, and never what the browser sent", async () => {
  const { createSettings } = await import("../server/places/settings.mjs");
  const view = { status: 200, body: { entries: [{ key: "ui.timezone", value: "UTC", source: "file", visibility: "shown", writeRoute: true, type: "string" }] } };
  const run = async (viewer) => {
    const seen = [];
    const daemon = { get: async () => view, post: async (p, b, by) => (seen.push(by), { status: 200, body: { ok: true } }), del: async () => ({ status: 200, body: { ok: true } }) };
    let out; await createSettings()({ method: "POST" }, null, { path: "/set", daemon, cfg: { writes: true }, viewer,
      readBody: async () => JSON.stringify({ key: "ui.timezone", value: "Europe/Berlin", by: { person: "someone-else" } }), json: (...a) => { out = a; } });
    return { by: seen[0], status: out[0] };
  };
  assert.deepEqual((await run({ actorEntityId: "ada", admittedEmail: "ada@example.test" })).by, { person: "ada" });
  assert.deepEqual((await run({ admittedEmail: "sam@example.test" })).by, { email: "sam@example.test" });
  assert.equal((await run({})).by, null);
});

test("an unset Yes/No or choice picks nothing for the person", () => {
  const yesNo = toHtml(inputTpl(entryOf({ key: "ui.compact", value: null, source: "default", visibility: "shown", writeRoute: true, type: "boolean" })));
  assert.doesNotMatch(yesNo, /<option value="false"[^>]*selected/, "not No");
  assert.match(yesNo, /<option value=""[^>]*selected[^>]*>Not set<\/option>/);
  const choice = toHtml(inputTpl(entryOf({ key: "terminal.tmux_server", value: null, source: "default", visibility: "shown", writeRoute: true, type: "enum", choices: ["default", "openrig"] })));
  assert.match(choice, /<option value=""[^>]*selected[^>]*>Not set<\/option>/);
  // Core's own empty choice (provider.selected offers "") reads Not set, never a blank line.
  const withEmpty = toHtml(inputTpl(entryOf({ key: "provider.selected", value: "", source: "default", visibility: "shown", writeRoute: true, type: "enum", choices: ["", "claude", "codex"] })));
  assert.match(withEmpty, /<option value=""[^>]*selected[^>]*>Not set<\/option>/, "the empty choice is named");
  assert.equal((withEmpty.match(/<option value=""/g) ?? []).length, 1, "one empty option, not two");
  // A set one stays as it was: no empty choice offered.
  assert.doesNotMatch(toHtml(inputTpl(entryOf({ key: "ui.compact", value: false, source: "file", visibility: "shown", writeRoute: true, type: "boolean" }))), /Not set/);
});

test("a setting that decides who can reach this computer says, beside its Save, when it takes effect and how to put it back; no extra step", () => {
  const e = entryOf({ key: "daemon.allowed_origins", value: "", source: "default", visibility: "shown", writeRoute: true, type: "string", appliesAt: "daemon_restart" });
  const page = toHtml(pageTpl({ ok: true, groups: [{ id: "general", entries: [e] }] }, "Bench", "", () => {}, { can: true, open: "daemon.allowed_origins" }));
  assert.match(page, /This decides which pages and addresses can reach OpenRig on this computer\. It takes effect when OpenRig next starts; if this Studio can't reach OpenRig after that, run rig config reset daemon\.allowed_origins on this computer to put it back\./);
  assert.match(page, /data-setting-save/); assert.doesNotMatch(page, /data-setting-confirm|Save it/);
  // Only on those settings, and only while its editor is open.
  const tz = entryOf({ key: "ui.timezone", value: "UTC", source: "file", visibility: "shown", writeRoute: true, type: "string" });
  assert.doesNotMatch(toHtml(pageTpl({ ok: true, groups: [{ id: "general", entries: [tz] }] }, "Bench", "", () => {}, { can: true, open: "ui.timezone" })), /data-setting-door/);
  assert.doesNotMatch(toHtml(pageTpl({ ok: true, groups: [{ id: "general", entries: [e] }] }, "Bench", "", () => {}, { can: true })), /data-setting-door/);
});

// (A text input's value is a property the string renderer doesn't print; settings-edit.html checks that path in a browser.)
test("a value OpenRig didn't confirm stays in the editor: the input holds it in place of the current one", () => {
  const theme = entryOf({ key: "ui.theme", value: "light", source: "file", visibility: "shown", writeRoute: true, type: "enum", choices: ["light", "dark"] });
  const page = toHtml(pageTpl({ ok: true, groups: [{ id: "general", entries: [theme] }] }, "Bench", "", () => {}, { can: true, open: "ui.theme", draft: { key: "ui.theme", value: "dark" } }));
  assert.match(page, /<option value="dark"[^>]*selected[^>]*>dark<\/option>/); assert.doesNotMatch(page, /<option value="light"[^>]*selected/);
  const yesNo = entryOf({ key: "ui.compact", value: false, source: "file", visibility: "shown", writeRoute: true, type: "boolean" });
  assert.match(toHtml(inputTpl(yesNo, "true")), /<option value="true"[^>]*selected[^>]*>Yes<\/option>/);
});
