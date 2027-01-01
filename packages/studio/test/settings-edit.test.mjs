// Settings change on this computer: through the host's real route, to a fake Core that keeps its settings and answers as Core's routes do
// (GET /api/config?view=browser, POST /api/config/:key { value } -> { ok, key, resolved }, DELETE -> back to the default, 400 { error }).
// Only a key Core's own view says can be written, shows and isn't set by the environment changes; the answer is Core's read-back; Core's
// refusal comes back in its words; a restart setting says so and nothing restarts. Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { entryOf, editable } from "../server/places/settings.mjs";
import { pageTpl, inputTpl, SWORDS } from "../web/places/settings/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-bearer-test", workspace: "Bench", lead: null, customer: null, owner: { name: "Ada" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
// Core's browser entries, as settings-browser.ts builds them (describeSettingKey's metadata beside each).
function fakeCore() {
  const state = { "ui.timezone": "America/Los_Angeles", "daemon.port": 7433, "ui.compact": false, "terminal.tmux_server": "default" };
  const calls = [];
  const entry = (key) => {
    const meta = { "ui.timezone": { writeRoute: true, type: "string", format: "an IANA time zone, like Europe/Berlin" }, "daemon.port": { writeRoute: true, type: "integer", range: { min: 1, max: 65535 } },
      "ui.compact": { writeRoute: true, type: "boolean" }, "terminal.tmux_server": { writeRoute: true, type: "enum", choices: ["default", "openrig"] } }[key];
    return { key, group: "general", value: state[key], defaultValue: { "ui.timezone": null, "daemon.port": 7433, "ui.compact": false, "terminal.tmux_server": "default" }[key], defaultKnown: true,
      source: state[key] === { "ui.timezone": null, "daemon.port": 7433, "ui.compact": false, "terminal.tmux_server": "default" }[key] ? "default" : "file", visibility: "shown", reason: null,
      scope: "Displayed daemon instance", application: "x", ...meta, appliesAt: key === "daemon.port" ? "daemon_restart" : "unknown" };
  };
  const view = () => ({ observedAt: "2026-01-01T10:00:00.000Z", sources: [], exclusions: [], readOnly: true, entries: [
    ...Object.keys(state).map(entry),
    { key: "slack.bot_token", group: "slack", value: null, defaultValue: null, defaultKnown: false, source: "file", visibility: "withheld", reason: "Credential contents are withheld.", writeRoute: true, type: "string", appliesAt: "unknown" },
    { key: "daemon.host", group: "general", value: "127.0.0.1", defaultValue: "127.0.0.1", defaultKnown: true, source: "env", visibility: "shown", reason: null, writeRoute: true, type: "string", appliesAt: "daemon_restart" },
    { key: "health.policy.window", group: "health", value: 5, defaultValue: 5, defaultKnown: true, source: "default", visibility: "shown", reason: null, writeRoute: false, appliesAt: "unknown" },
  ] });
  const fetchImpl = async (u, init = {}) => {
    const url = new URL(String(u)), p = url.pathname + url.search, method = init.method ?? "GET";
    calls.push([method, p, init.body ? JSON.parse(init.body) : null]);
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && p === "/api/config?view=browser") return reply(200, view());
    const m = /^\/api\/config\/([a-z0-9_.-]+)$/.exec(url.pathname);
    if (m && method === "POST") {
      const key = m[1], v = JSON.parse(init.body).value;
      if (key === "daemon.port" && !/^\d+$/.test(v)) return reply(400, { error: "daemon.port must be a whole number from 1 to 65535" });
      if (key === "ui.timezone" && !/^[A-Za-z_]+\/[A-Za-z_]+$/.test(v)) return reply(400, { error: `Invalid time zone '${v}'` });
      state[key] = key === "daemon.port" ? Number(v) : key === "ui.compact" ? v === "true" : v;
      return reply(200, { ok: true, key, resolved: { value: state[key], source: "file" } });
    }
    if (m && method === "DELETE") { state[m[1]] = { "ui.timezone": null, "daemon.port": 7433, "ui.compact": false, "terminal.tmux_server": "default" }[m[1]]; return reply(200, { ok: true, key: m[1], resolved: { value: state[m[1]], source: "default" } }); }
    return reply(404, {});
  };
  return { state, calls, fetchImpl };
}
async function serve(t, core, over = {}) {
  const cfg = { ...CFG, ...over };
  const h = await createHost(cfg, { fetchImpl: core.fetchImpl, boxChat: { handle: async () => [200, { groups: [] }] } });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port; const base = `http://127.0.0.1:${cfg.port}`;
  return { base, post: (p, body, origin = base) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) }),
    get: (p) => fetch(base + p) };
}
const writes = (core) => core.calls.filter(([m]) => m !== "GET");

test("the page's read: which settings can change, by Core's own description; never a withheld, environment-set or unwritable one", async (t) => {
  const core = fakeCore(), s = await serve(t, core);
  const d = await (await s.get("/api/places/settings/")).json(), all = d.groups.flatMap((g) => g.entries), by = (k) => all.find((e) => e.key === k);
  assert.equal(d.canChange, true);
  assert.deepEqual(by("ui.timezone").edit, { type: "string", format: "an IANA time zone, like Europe/Berlin" });
  assert.deepEqual(by("daemon.port").edit, { type: "integer", range: { min: 1, max: 65535 } });
  assert.deepEqual(by("terminal.tmux_server").edit, { type: "enum", choices: ["default", "openrig"] });
  assert.equal(by("slack.bot_token").edit, undefined, "a withheld setting (a secret) never changes here"); assert.equal(by("slack.bot_token").value, undefined);
  assert.equal(by("daemon.host").edit, undefined); assert.equal(by("daemon.host").fromEnv, true, "an environment variable wins: said, not offered");
  assert.equal(by("health.policy.window").edit, undefined, "Core takes no write for it");
  assert.equal((await (await serve(t, fakeCore(), { writes: false })).get("/api/places/settings/").then((r) => r.json())).canChange, false);
});

test("a change: Core's POST with exactly { value }, then the setting as Core reads it now", async (t) => {
  const core = fakeCore(), s = await serve(t, core);
  const r = await (await s.post("/api/places/settings/set", { key: "ui.timezone", value: "Europe/Berlin" })).json();
  assert.equal(r.ok, true); assert.equal(r.entry.value, "Europe/Berlin"); assert.equal(r.entry.source, "file"); assert.equal(r.restart, undefined);
  assert.deepEqual(writes(core), [["POST", "/api/config/ui.timezone", { value: "Europe/Berlin" }]]);
  const port = await (await s.post("/api/places/settings/set", { key: "daemon.port", value: "7500" })).json();
  assert.equal(port.ok, true); assert.equal(port.entry.value, 7500); assert.equal(port.restart, true, "takes effect at a restart: said");
  assert.ok(!core.calls.some(([, p]) => /restart|daemon\/stop|shutdown/.test(p)), "nothing restarts by itself");
});

test("reset: Core's DELETE, then the default as Core reads it", async (t) => {
  const core = fakeCore(), s = await serve(t, core);
  const r = await (await s.post("/api/places/settings/reset", { key: "ui.timezone" })).json();
  assert.equal(r.ok, true); assert.equal(r.entry.value, null, "back to no zone (the page says Not set)"); assert.equal(r.entry.source, "default");
  assert.deepEqual(writes(core), [["DELETE", "/api/config/ui.timezone", null]]);
});

test("Core's refusal comes back in Core's words; nothing else is written", async (t) => {
  const core = fakeCore(), s = await serve(t, core);
  const r = await s.post("/api/places/settings/set", { key: "daemon.port", value: "seventy" });
  assert.equal(r.status, 400); assert.equal((await r.json()).why, "daemon.port must be a whole number from 1 to 65535");
  assert.equal(core.state["daemon.port"], 7433);
});

test("refused before Core is asked: a secret, an environment-set or unwritable key, an unknown key, init-workspace, a bad body, writes off, another site", async (t) => {
  const core = fakeCore(), s = await serve(t, core);
  for (const [body, code, why] of [
    [{ key: "slack.bot_token", value: "x" }, 403, "That setting can't be changed here."],
    [{ key: "daemon.host", value: "0.0.0.0" }, 403, "That setting can't be changed here."],
    [{ key: "health.policy.window", value: "9" }, 403, "That setting can't be changed here."],
    [{ key: "no.such.key", value: "1" }, 403, "That setting can't be changed here."],
    [{ key: "init-workspace", value: "1" }, 400, "That isn't a setting and a value."],
    [{ key: "../etc", value: "1" }, 400, "That isn't a setting and a value."],
    [{ key: "ui.timezone", value: 5 }, 400, "That isn't a setting and a value."],
  ]) {
    const r = await s.post("/api/places/settings/set", body);
    assert.equal(r.status, code, JSON.stringify(body)); assert.equal((await r.json()).why, why, JSON.stringify(body));
  }
  assert.deepEqual(writes(core), [], "Core was never asked to write");
  const off = await serve(t, core, { writes: false });
  const o = await off.post("/api/places/settings/set", { key: "ui.timezone", value: "Europe/Berlin" });
  assert.equal(o.status, 403); assert.equal((await o.json()).why, "Changing settings is turned off on this Studio.");
  const x = await s.post("/api/places/settings/set", { key: "ui.timezone", value: "Europe/Berlin" }, "https://elsewhere.example");
  assert.equal(x.status, 403, "a page from another site can't change a setting");
  assert.deepEqual(writes(core), []);
});

test("the page: Change only where it may; the input by Core's rules; the lede says how to change one", () => {
  const view = { ok: true, canChange: true, groups: [{ id: "general", entries: [
    entryOf({ key: "ui.compact", value: false, source: "default", visibility: "shown", writeRoute: true, type: "boolean" }),
    entryOf({ key: "terminal.tmux_server", value: "default", source: "default", visibility: "shown", writeRoute: true, type: "enum", choices: ["default", "openrig"] }),
    entryOf({ key: "daemon.port", value: 7433, source: "file", visibility: "shown", writeRoute: true, type: "integer", range: { min: 1, max: 65535 }, appliesAt: "daemon_restart" }),
    entryOf({ key: "daemon.host", value: "127.0.0.1", source: "env", visibility: "shown", writeRoute: true, type: "string" }),
    entryOf({ key: "slack.bot_token", value: null, source: "file", visibility: "withheld", writeRoute: true, reason: "Credential contents are withheld." }),
  ] }] };
  const page = toHtml(pageTpl(view, "Bench", "", () => {}, { can: true }));
  assert.equal((page.match(/data-setting-edit/g) ?? []).length, 3, "ui.compact, terminal.tmux_server, daemon.port");
  assert.match(page, /To change a setting, use its Change button, or run/);
  assert.match(page, /Set by an environment variable, which wins over this page/);
  assert.equal((toHtml(pageTpl(view, "Bench", "", () => {}, { can: false })).match(/data-setting-edit/g) ?? []).length, 0, "no Change where writes are off");
  const open = toHtml(pageTpl(view, "Bench", "", () => {}, { can: true, open: "daemon.port" }));
  assert.match(open, /type="number"[^>]*min="1"[^>]*max="65535"|min="1"[^>]*max="65535"[^>]*type="number"/); assert.match(open, /From 1 to 65535\./); assert.match(open, /data-setting-reset/);
  assert.match(toHtml(inputTpl(view.groups[0].entries[0])), /<option value="true"[^>]*>Yes<\/option><option value="false"[^>]*selected[^>]*>No<\/option>/);
  assert.match(toHtml(inputTpl(view.groups[0].entries[1])), /<option value="default"[^>]*selected[^>]*>default<\/option><option value="openrig"/);
  assert.equal(editable({ writeRoute: true, visibility: "withheld", source: "file" }), false);
  assert.equal(SWORDS.savedRestart, "Saved. It takes effect when OpenRig restarts; restart it when you're ready.");
});

test("saved, but the read again fails: the answer says so (unread), never an old value beside Saved", async (t) => {
  const core = fakeCore(), inner = core.fetchImpl; let views = 0;
  core.fetchImpl = async (u, init = {}) => {
    if (String(u).endsWith("/api/config?view=browser") && (init.method ?? "GET") === "GET" && ++views === 2) return new Response("{}", { status: 503 });
    return inner(u, init);
  };
  const s = await serve(t, core);
  const r = await (await s.post("/api/places/settings/set", { key: "ui.timezone", value: "Europe/Berlin" })).json();
  assert.deepEqual(r, { ok: true, unread: true }); assert.equal(core.state["ui.timezone"], "Europe/Berlin");
});

test("the setting that chooses this Studio's door is the operator's: never editable in Studio, and a change or reset from Studio is refused", async () => {
  const doorEntry = { key: "studio.environment_file", group: "studio", value: "/etc/openrig/studio-environment.json", source: "file", visibility: "shown", writeRoute: true, type: "string" };
  assert.equal(editable(doorEntry), false);
  assert.equal(entryOf(doorEntry).edit, undefined);
  const { change } = await import("../server/places/settings.mjs").then((m) => ({ change: m.default }));
  const sent = [];
  const daemon = { get: async () => ({ status: 200, body: { entries: [doorEntry] } }), post: async (...a) => { sent.push(a); return { status: 200, body: { ok: true } }; }, del: async (...a) => { sent.push(a); return { status: 200, body: { ok: true } }; } };
  for (const at of ["/set", "/reset"]) {
    let out; const json = (code, body) => { out = { code, body }; };
    await change({ method: "POST" }, {}, { path: at, daemon, json, cfg: { writes: true, door: "/x/door.mjs" }, readBody: async () => JSON.stringify({ key: "studio.environment_file", value: "/tmp/mine.json" }) });
    assert.equal(out.code, 403, at); assert.match(out.body.why, /set on its computer/);
  }
  assert.deepEqual(sent, [], "nothing reached Core");
});
