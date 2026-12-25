// Settings: this computer's OpenRig settings, read only, from Core's browser-safe view (GET /api/config?view=browser). A secret's value never
// reaches the page: only Core's view is read, and it withholds them. A paired machine's settings aren't read on this version of OpenRig.
// Invented machines and values.
import test from "node:test";
import assert from "node:assert/strict";
import { createSettings, settingsAnswer, entryOf, SETTINGS_WORDS, BROWSER_VIEW } from "../server/places/settings.mjs";
import place, { sourceWords, groupLabel, valueWords, matching, pageTpl, SWORDS } from "../web/places/settings/index.mjs";
import { PLACES } from "../web/shell/registry.mjs";
import { makeRouter } from "../web/shell/router.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const BODY = { observedAt: "2026-12-16T22:40:00.000Z", sources: [{ id: "general", state: "present", path: "~/.openrig/config.json", detail: "Environment > file > default." }],
  entries: [
    { key: "daemon.port", group: "daemon", value: 7433, defaultValue: 7433, defaultKnown: true, source: "default", visibility: "shown", appliesAt: "daemon_restart" },
    { key: "ui.timezone", group: "ui", value: "America/Los_Angeles", defaultValue: "UTC", defaultKnown: true, source: "file", visibility: "shown" },
    { key: "slack.botToken", group: "slack", value: null, defaultValue: null, defaultKnown: false, source: "file", visibility: "withheld", reason: "Credential contents are withheld." },
    { key: "files.allowlist", group: "daemon", value: ["/w", "/x"], source: "env", visibility: "shown", extra: { nested: true } },
  ], exclusions: ["Provider credentials and private runtime files are outside CONFIG."], readOnly: true };
const machines = { machines: async () => ({ machines: [{ id: "laptop", name: "Rosa's laptop" }] }) };
function call(answer, path) {
  const asked = []; let out = null;
  const daemon = { get: async (/** @type {string} */ u) => { asked.push(u); return answer; } };
  return createSettings({ machines })({ method: "GET" }, null, { path, daemon, json: (/** @type {number} */ code, /** @type {any} */ body) => { out = { code, body }; } }).then((handled) => ({ handled, out, asked }));
}

test("this computer's settings: only Core's browser-safe view, in Core's groups and order", async () => {
  const { out, asked } = await call({ status: 200, body: BODY }, "/");
  assert.deepEqual(asked, [BROWSER_VIEW], "never the plain /api/config or a key's read");
  assert.equal(out.body.ok, true); assert.equal(out.body.machine, null);
  assert.deepEqual(out.body.groups.map((g) => [g.id, g.entries.map((e) => e.key)]), [["daemon", ["daemon.port", "files.allowlist"]], ["ui", ["ui.timezone"]], ["slack", ["slack.botToken"]]]);
  const token = out.body.groups[2].entries[0];
  assert.equal(token.visibility, "withheld"); assert.equal("value" in token && token.value !== null, false, "a withheld value is never carried");
  assert.equal(out.body.groups[0].entries[1].extra, undefined, "only the fields the page shows");
  assert.equal(out.body.groups[0].entries[0].restart, true);
});

test("a paired machine's settings: never asked of Core (it would answer with this computer's), the page says where they show", async () => {
  // Core answers a ?host= read with THIS computer's settings: that answer must never be asked for, or shown as the other machine's.
  const { out, asked } = await call({ status: 200, body: BODY }, "/m/laptop");
  assert.ok(!asked.some((u) => u.startsWith("/api/config")), "no settings read for another machine");
  assert.deepEqual(out.body, { ok: false, why: SETTINGS_WORDS.elsewhere("Rosa's laptop"), machine: { id: "laptop", name: "Rosa's laptop" } });
  assert.match(out.body.why, /Rosa's laptop's own Studio/);
  const none = await call({ status: 200, body: BODY }, "/m/elsewhere");
  assert.equal(none.out.code, 404); assert.equal(none.out.body.why, SETTINGS_WORDS.machine); assert.deepEqual(none.asked, []);
  const other = await call({ status: 200, body: BODY }, "/somewhere");
  assert.equal(other.handled, false);
});

test("each refusal says what's missing", () => {
  assert.deepEqual(settingsAnswer({ status: 404, body: {} }), { ok: false, why: SETTINGS_WORDS.olderHere });
  assert.deepEqual(settingsAnswer(null), { ok: false, why: SETTINGS_WORDS.unread });
  assert.deepEqual(settingsAnswer({ status: 503, body: { error: "settings_unavailable" } }), { ok: false, why: SETTINGS_WORDS.unread });
  assert.equal(entryOf({ group: "x" }), null, "a setting with no key is dropped");
  const leak = entryOf({ key: "slack.botToken", group: "slack", value: "xoxb-should-never-travel", defaultValue: "d", defaultKnown: true, source: "file", visibility: "withheld", reason: "Credential contents are withheld." });
  assert.equal("value" in leak, false, "a withheld entry carries no value, even if Core's answer had one"); assert.equal("defaultValue" in leak, false);
});

test("the page: words for values, sources and groups; a search keeps only matching settings; withheld says so, never a value", () => {
  assert.equal(sourceWords("env"), "Environment variable"); assert.equal(sourceWords("file"), "Settings file"); assert.equal(sourceWords("default"), "Default");
  assert.equal(groupLabel("health_policy"), "Health policy"); assert.equal(groupLabel("ui"), "UI");
  assert.equal(valueWords(["/w", "/x"]), "/w, /x"); assert.equal(valueWords(true), "Yes"); assert.equal(valueWords(""), SWORDS.empty);
  const d = settingsAnswer({ status: 200, body: BODY }, null);
  assert.deepEqual(matching(d.groups, "timezone").map((g) => g.id), ["ui"]);
  const h = toHtml(pageTpl(d, "harbor-box", "", () => {}));
  assert.match(h, /OpenRig's settings on harbor-box/); assert.match(h, /<code class="mono">rig config set &lt;setting&gt; &lt;value&gt;<\/code> on harbor-box\./);
  assert.match(h, /Default: UTC/, "a value that differs from its default says the default");
  assert.match(h, new RegExp(`${SWORDS.withheld}[\\s\\S]*Credential contents are withheld\\.`));
  assert.match(h, /Takes effect when OpenRig restarts\./);
  assert.match(toHtml(pageTpl(d, "harbor-box", "nothing-like-this", () => {})), /No setting matches\./);
  assert.match(toHtml(pageTpl({ ok: false, why: "why words" }, "harbor-box", "", () => {})), /why words/);
});

test("the place: last in the strip, at /settings and /settings/m/<machine>", () => {
  assert.equal(PLACES.at(-1).id, "settings"); assert.equal(place.glyph, "settings"); assert.equal(place.label, "Settings");
  assert.deepEqual(place.parse([]), {}); assert.deepEqual(place.parse(["m", "laptop"]), { machine: "laptop" }); assert.equal(place.parse(["x"]), null);
  const r = makeRouter(PLACES);
  assert.equal(r.href({ settings: {} }), "/settings"); assert.equal(r.href({ settings: { machine: "laptop" } }), "/settings/m/laptop");
  assert.deepEqual(r.parse("/settings/m/laptop").route, { machine: "laptop" });
});
