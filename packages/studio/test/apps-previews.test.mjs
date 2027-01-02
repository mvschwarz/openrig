// Preview what your team builds: in Apps, the team's previews are their own group above the apps, only when there is one;
// each card names its project and branch, says where it lives and whether it's running, and opens at its Studio
// address /apps/preview/<id>, the same link an agent gives. Invented previews.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import place, { placeTpl, previewsTpl, previewHref, previewState, previewHeld, heldTpl, shareTpl, PREVIEW_WORDS as PWORDS, AWORDS, topTripNow, chosenAnyway, chooseAnyway } from "../web/places/apps/index.mjs";
import { APP_PATH } from "../web/shell/markdown.mjs";
import * as nodeFs from "node:fs"; import * as nodeOs from "node:os"; import * as nodePath from "node:path";
const require_fs = () => nodeFs, require_os = () => nodeOs, require_path = () => nodePath;

const P = [
  { id: "shed-site/main", project: "shed-site", branch: "main", label: "shed-site · main", state: "running", folder: "shed", link: "/apps/preview/shed-site/main" },
  { id: "shed-site/feature-quote", project: "shed-site", branch: "feature/quote", label: "shed-site · feature/quote", state: "stopped", folder: "wt/shed-quote", link: "/apps/preview/shed-site/feature-quote" }];
const APPS = [{ id: "notes", name: "Notes", folder: "", sub: "" }];

test("the group: above the apps, a card per worktree with its label, folder and state; none at all when there are no previews", () => {
  const h = toHtml(placeTpl({ apps: APPS, previews: P, href: (k) => `/apps/${k}` }));
  const g = h.indexOf("data-previews"), a = h.indexOf('data-app="notes"');
  assert.ok(g > 0 && a > g, "Previews come first");
  assert.match(h, new RegExp(`<b>${PWORDS.group}</b>`)); assert.match(h, new RegExp(`<b>${AWORDS.title}</b>`), "the apps then head their own section");
  assert.match(h, /href="\/apps\/preview\/shed-site\/main"><span class="or-cover-text">shed-site · main<\/span><\/a>/);
  assert.match(h, /data-preview="shed-site\/feature-quote" data-state="stopped"/);
  assert.match(h, /data-preview-folder>wt\/shed-quote</, "two worktrees read apart by where they live");
  assert.match(h, new RegExp(`or-dot hollow[^>]*></span>${PWORDS.stopped}`));
  assert.ok(!/3000|127\.0\.0\.1/.test(h), "no port and no address on a card");
  assert.ok(!h.includes("data-preview-public"), "nothing about outside access when it's on this machine's own address");
  const open = toHtml(previewsTpl([{ ...P[0], open: true }]));
  assert.match(open, new RegExp(`data-preview-public title="[^"]+">${PWORDS.open}<`), "started on every address: the card says it's open outside Studio");
  assert.equal(toHtml(previewsTpl([])), "");
  const none = toHtml(placeTpl({ apps: APPS, previews: [], href: (k) => `/apps/${k}` }));
  assert.ok(!none.includes("data-previews") && !none.includes(`<b>${AWORDS.title}</b>`), "no group, and the apps look as they did");
  assert.match(toHtml(placeTpl({ apps: [], previews: P, href: () => "" })), /data-previews/, "previews with no apps: no 'No apps yet' line under them");
  assert.ok(!toHtml(placeTpl({ apps: [], previews: P, href: () => "" })).includes(AWORDS.none));
});

test("its address: /apps/preview/<project>/<branch> is the place's own route, stays inside Studio in chat and Work, and round-trips", () => {
  assert.deepEqual(place.parse(["preview", "shed-site", "main"]), { app: "", preview: "shed-site/main" });
  assert.equal(place.href({ preview: "shed-site/main" }), "/preview/shed-site/main");
  assert.deepEqual(place.parse(["notes"]), { app: "notes" }, "an app is still an app");
  assert.equal(place.parse(["preview", "a"]), null); assert.equal(place.parse(["preview", "a", "b", "c"]), null);
  assert.equal(previewHref("shed-site/feature-quote"), "/apps/preview/shed-site/feature-quote");
  assert.match(previewHref("shed-site/main"), APP_PATH, "markdown keeps the agent's preview link inside Studio");
});

test("open on every address: held until Preview anyway; the card's title is the same line and fix", () => {
  assert.equal(previewHeld({ state: "running", open: true }), true);
  assert.equal(previewHeld({ state: "running", open: true }, true), false, "chosen for this tab");
  assert.equal(previewHeld({ state: "running" }), false, "this machine only");
  assert.equal(previewHeld({ state: "stopped", open: true }), false, "a stopped one has its own line");
  const h = toHtml(heldTpl());
  assert.match(h, /data-preview-held/); assert.ok(h.includes(PWORDS.openWhy) && h.includes(PWORDS.openFix) && h.includes(PWORDS.anyway));
  assert.equal(PWORDS.openLine, `${PWORDS.openWhy} ${PWORDS.openFix}`);
  assert.ok(toHtml(previewsTpl([{ ...P[0], open: true }])).includes(PWORDS.openFix), "the card's title says the fix too");
});

test("a held preview makes no sign-in trip first (the trip would load its slot at top level); once chosen, the trip as before", () => {
  assert.equal(topTripNow({ top: "https://slot.example/_openrig/auth" }, true), false, "held: no trip, the hold's line first");
  assert.equal(topTripNow({ top: "https://slot.example/_openrig/auth" }, false), true);
  assert.equal(topTripNow({}, false), false, "no door: no trip");
});

test("Preview anyway is kept for this tab even when sessionStorage throws (a locked-down browser)", () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new Error("SecurityError: storage is disabled"); } });
  try {
    const id = "shed-site/throws";
    assert.equal(chosenAnyway(id), false, "unread storage: not chosen");
    assert.doesNotThrow(() => chooseAnyway(id));
    assert.equal(chosenAnyway(id), true, "kept in the page for this tab");
    assert.equal(previewHeld({ state: "running", open: true }, chosenAnyway(id)), false);
  } finally { if (had) Object.defineProperty(globalThis, "sessionStorage", had); else delete globalThis.sessionStorage; }
});

test("states: running, stopped, a removed worktree; each its own dot and word", () => {
  assert.deepEqual(previewState({ state: "running" }), { dot: "ok", word: PWORDS.running });
  assert.deepEqual(previewState({ state: "stopped" }), { dot: "hollow", word: PWORDS.stopped });
  assert.deepEqual(previewState({ state: "removed" }), { dot: "off", word: PWORDS.removed });
});

test("Work: a 'Preview: <id>' result is a link to that preview in Apps (one id rule, PREVIEW_ID); anything else stays text", async () => {
  const { evidenceTargetForResult } = await import("../server/places/work.mjs");
  assert.deepEqual(evidenceTargetForResult("Preview: shed-site/feature-quote"), { kind: "preview", label: "Preview: shed-site/feature-quote", ref: "shed-site/feature-quote" });
  assert.equal(evidenceTargetForResult("Preview: Shed-Site/Main").ref, "shed-site/main");
  // Agents write it inline. A result that STARTS with the token links it; the rest stays its text.
  assert.deepEqual(evidenceTargetForResult("Preview: shed-app/tidy (Studio: /apps/preview/shed-app/tidy; restarted) Tidy now shows the borrower in bold."),
    { kind: "preview", label: "Preview: shed-app/tidy", ref: "shed-app/tidy", rest: "(Studio: /apps/preview/shed-app/tidy; restarted) Tidy now shows the borrower in bold." });
  assert.equal(evidenceTargetForResult("Preview: shed-app/tidy; restarted").rest, "; restarted");
  // The builder ended the token with the sentence's full stop, and the link took it.
  for (const [t, rest] of [["Preview: shed-app/tidy. 'N tools out' added under the list.", ". 'N tools out' added under the list."], ["Preview: shed-site/feature-quote.", "."],
    ["Preview: shed-site/feature-quote, then restarted", ", then restarted"], ["Preview: shed-app/tidy!", "!"], ["Preview: shed-app/tidy: ready", ": ready"]]) {
    const r = evidenceTargetForResult(t);
    assert.equal(r.ref, t.includes("tidy") ? "shed-app/tidy" : "shed-site/feature-quote", t); assert.equal(r.rest, rest, t);
  }
  const { previewLinked } = await import("../web/places/apps/preview-id.mjs");
  assert.equal(previewLinked("Preview: shed-app/tidy. Done."), "Preview: [shed-app/tidy](/apps/preview/shed-app/tidy). Done.", "the Markdown link stops before the full stop too");
  for (const t of ["Preview: http://localhost:3000", "Preview: ../etc/x", "Preview: shed-site", "Preview: shed-app~tidy", "Preview: a/b/c", "See Preview: a/b"])
    assert.notEqual(evidenceTargetForResult(t).kind, "preview", t);
  const { fakeEl } = await import("./browser/tpl-string.mjs");
  const { default: work } = await import("../web/places/work/index.mjs");
  const savedDocument = globalThis.document; globalThis.document = { querySelector: () => ({}) };
  try {
    const el = fakeEl({ innerHTML: "" });
    const plan = { ok: true, mission: { id: "m" }, slice: { key: "a", title: "Slice", deps: null, result: ["Preview: shed-site/feature-quote shows the quote"], resultLinks: [{ kind: "preview", label: "Preview: shed-site/feature-quote", ref: "shed-site/feature-quote", rest: "shows the quote" }], items: [] } };
    await work.main(el, { mission: "m", slice: "a" }, { href: (x) => JSON.stringify(x), api: async (p) => p === "/api/studio/apps" ? { ok: true, apps: [] } : p.startsWith("/api/places/work/plan?") ? plan : { ok: true, items: [] } }, new AbortController().signal);
    assert.match(el.innerHTML, /<a class="lnk" href="\/apps\/preview\/shed-site\/feature-quote" data-preview-link>Preview: shed-site\/feature-quote<\/a> <span>shows the quote<\/span>/, "the saved result opens the intended worktree; its words stay");
  } finally { if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument; }
});

test("the id Studio makes is the documented link (shed-site on feature/quote is /apps/preview/shed-site/feature-quote)", async () => {
  const fs = await import("node:fs");
  const { discover } = await import("../server/previews.mjs");
  const os = await import("node:os"), path = await import("node:path");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "brief-")));
  try {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@team/shed-site" }));
    const [f] = await discover({ roots: [root], listeners: [{ port: 3001, pid: 1, cwd: root, cmd: "npm run dev" }], git: async () => ({ top: root, branch: "feature/quote", repo: "x", main: root }) });
    assert.equal(previewHref(f.base), "/apps/preview/shed-site/feature-quote");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Work: a work item's closing answer that starts 'Preview: <project>/<branch>' links it, in the answer and the plan's ending line", async () => {
  const { previewLinked } = await import("../web/places/apps/preview-id.mjs");
  const said = "Preview: shed-app/main (Studio: /apps/preview/shed-app/main). Main now shows 'N tools out'.";
  assert.equal(previewLinked(said), "Preview: [shed-app/main](/apps/preview/shed-app/main) (Studio: /apps/preview/shed-app/main). Main now shows 'N tools out'.");
  assert.equal(previewLinked(`Done.\n  Preview: Shed-App/Tidy\nThanks`), "Done.\n  Preview: [shed-app/tidy](/apps/preview/shed-app/tidy)\nThanks", "any line, kept indented");
  for (const t of ["Preview: [shed-app · main](/apps/preview/shed-app/main)", "See Preview: a/b", "Preview: shed-app~main", "no preview here"]) assert.equal(previewLinked(t), t, t);
  const { markdown } = await import("../web/shell/markdown.mjs");
  const md = await markdown(previewLinked(said), { ctx: { href: () => "", api: async () => ({ ok: false }) }, studioFallback: true });
  assert.match(md, /<a class="lnkin" href="\/apps\/preview\/shed-app\/main">shed-app\/main<\/a>/, "through Studio's own Markdown renderer, the item's answer links its preview");
  assert.doesNotMatch(await markdown(said, { ctx: { href: () => "", api: async () => ({ ok: false }) }, studioFallback: true }), /href="\/apps\/preview\/shed-app\/main">shed-app/, "control: without it, the token never links");
  const { endingHtml } = await import("../web/places/work/plan.mjs");
  const line = toHtml(endingHtml({ reason: "no-follow-on", resolution: said }, { href: () => "" }));
  assert.match(line, /Ended here: <a class="or-link" href="\/apps\/preview\/shed-app\/main" data-preview-link>Preview: shed-app\/main<\/a>/);
});

test("the registry re-keys an entry kept under an older id form (the '~' ids), so its worktree gets today's id", (t) => {
  const fs = require_fs(), os = require_os(), path = require_path();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prev-rekey-")), wt = fs.mkdtempSync(path.join(os.tmpdir(), "wt-")); t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(wt, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(dir, "previews.json"), JSON.stringify({ previews: { "shed~main": { project: "shed", branch: "main", worktree: wt, port: 3000 } } }));
  return import("../server/previews.mjs").then(({ registry }) => {
    const l = registry(dir).refresh([{ base: "shed/main", project: "shed", branch: "main", worktree: wt, port: 3001 }]);
    assert.deepEqual(l.map((x) => [x.id, x.state]), [["shed/main", "running"]]);
  });
});

test("another device: previews not shared on the tailnet yet say so, give each command with Copy, and say who can then open them", () => {
  const cmds = [9481, 9482].map((p) => `tailscale serve --bg --https=${p} http://127.0.0.1:${p}`);
  const h = toHtml(shareTpl({ reachable: false, share: cmds }));
  assert.ok(h.includes(PWORDS.onlyHere) && h.includes(PWORDS.shareHow), "the words");
  for (const c of cmds) assert.ok(h.includes(`<code>${c}</code>`) && h.includes(`data-copy="${c}"`), c);
  assert.match(h, /Anyone who can open this Studio can then open them\. To limit who that is, see <a class="or-link" href="https:\/\/openrig\.ai\/help\/tailscale\/"[^>]*>Lock down your tailnet<\/a>\. Your team's lead can do this for you: just ask it\./);
  assert.equal(toHtml(shareTpl({ reachable: true })), "", "nothing when they can open");
  assert.equal(toHtml(shareTpl(null)), "");
  const plain = toHtml(shareTpl({ reachable: false }));
  assert.ok(plain.includes(PWORDS.onlyHere) && !plain.includes("tailscale"), "not on a tailnet name: the honest line only, no commands");
  const placed = toHtml(placeTpl({ apps: [], previews: Object.assign([...P], { here: { reachable: false, share: cmds } }), href: () => "" }));
  assert.ok(placed.indexOf("data-preview-share") > placed.indexOf("data-previews"), "inside the Previews group, above its cards");
});


test("the place's share commands copy: Apps wires its Copy buttons after drawing the cards, as the preview page does", async () => {
  const { fakeEl } = await import("./browser/tpl-string.mjs");
  const savedDocument = globalThis.document;
  globalThis.document = { createElement: () => ({ style: {}, setAttribute() {}, append() {} }), querySelector: () => null, body: { append() {} } };
  try {
    const wired = [];
    const el = fakeEl({ innerHTML: "", addEventListener: (type) => wired.push(type), contains: () => true, querySelector: () => null });
    const here = { reachable: false, share: ["tailscale serve --bg --https=9481 http://127.0.0.1:9481"] };
    const api = async (p) => (p === "/api/studio/previews" ? { ok: true, previews: P, here } : p.startsWith("/api/studio/apps") ? { ok: true, apps: APPS } : { ok: true, apps: [], items: [] });
    await place.main(el, {}, { api, href: (x) => JSON.stringify(x), store: { get: (_k, d = null) => d, set() {} } }, new AbortController().signal);
    assert.match(el.innerHTML, /data-copy="tailscale serve/, "the place drew the share command with Copy");
    assert.ok(wired.includes("click"), "and its Copy buttons are wired");
  } finally { if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument; }
});

test("a preview's page asks Studio for a fresh entry every time (the shell's cache could hand back a ticket another preview's open has since replaced)", async () => {
  const { fakeEl } = await import("./browser/tpl-string.mjs");
  const calls = [];
  const el = fakeEl({ innerHTML: "", addEventListener() {}, contains: () => true, querySelector: () => null });
  const api = async (p, init) => { calls.push([p, init]); return { ok: false }; };
  await place.main(el, { preview: "shed-site/feature-quote" }, { api, href: (x) => JSON.stringify(x), store: { get: (_k, d = null) => d, set() {} } }, new AbortController().signal);
  const open = calls.find(([p]) => /\/api\/studio\/previews\/.+\/open$/.test(p));
  assert.ok(open, "it asked for the entry");
  assert.equal(open[1]?.fresh, true, "a fresh read, never the cache's");
  assert.ok(open[1]?.signal, "and still stops with the page");
});
