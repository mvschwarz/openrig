// A Studio with other machines paired (Core's host registry, read through /api/places/machines/) still reads Work, Needs you, Files and
// Sign-ins from this machine only. An empty or unread answer there must never look like the fleet's empty success: each page says so in its
// own words, and a one-machine Studio reads exactly as before. Invented names and machines only.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fakeEl, toHtml } from "./browser/tpl-string.mjs";
import { pairedMachines, hasPaired } from "../web/shell/paired.mjs";
import workPlace, { IN_FLIGHT_EMPTY } from "../web/places/work/index.mjs";
import { latest } from "../web/places/work/latest.mjs";
import needs, { teamsElsewhere } from "../web/places/needs/index.mjs";
import { NWORDS } from "../web/places/needs/filters.mjs";
import { handle as needsServer } from "../server/places/needs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import filesPlace, { FWORDS } from "../web/places/files/index.mjs";
import accounts, { SIGNIN_UNSET, signinUnset, runsNoAgents } from "../web/places/accounts/index.mjs";
import { createHost } from "../server/host.mjs";
import createCoreNetwork, { WHY } from "../modules/network/core.mjs";
import { chooserOf } from "../web/shell/frame.mjs";
import { buildModel, LWORDS } from "../web/places/agents/locations.mjs";

const MACHINES = { machines: [{ id: "laptop", name: "Rosa's laptop", reach: "ok" }, { id: "m-dock", name: "Dock", reach: "ok" }] };
const NONE = { machines: [] };
const signal = new AbortController().signal;
const FLEET_WORK = "This Studio can't read work from your other machines yet, so this isn't the fleet's work. Meanwhile: run <code>rig queue list</code> on the machine, or open its TUI.";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}), createElement: () => ({}), head: { appendChild() {} }, addEventListener() {}, removeEventListener() {}, visibilityState: "visible" }; globalThis.location = { pathname: "/", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

test("pairedMachines: the list when it reads, [] with none, null when it can't be read; one read per page", async () => {
  let calls = 0;
  const ctx = { api: async () => { calls++; return MACHINES; } };
  assert.deepEqual((await pairedMachines(ctx)).map((m) => m.id), ["laptop", "m-dock"]);
  await pairedMachines(ctx); assert.equal(calls, 1, "the page's parts share one read");
  assert.deepEqual(await pairedMachines({ api: async () => NONE }), []);
  assert.equal(await pairedMachines({ api: async () => ({ machines: [], why: "Your other machines couldn't be listed just now." }) }), null);
  assert.equal(await pairedMachines({ api: async () => ({ ok: false, status: 404, why: "Not a Studio route." }) }), null);
  assert.equal(await pairedMachines({ api: async () => { throw new Error("offline"); } }), null);
  assert.equal(hasPaired(null), false); assert.equal(hasPaired([]), false); assert.equal(hasPaired([{ id: "laptop" }]), true);
});

// ---- Work ----
// A page element with real children: the Work frame (the line, then the view's own element) and each view's render root nest in it, and
// its HTML is its children's, in order (the shared fakeEl holds one template only).
function domEl() {
  const doc = { createElement: () => node() };
  function node() {
    /** @type {any} */ const n = { style: {}, parentNode: null, ownerDocument: doc, children: [], html: null,
      replaceChildren(...k) { for (const c of n.children) if (!k.includes(c)) c.parentNode = null; for (const c of k) c.parentNode = n; n.children = k; n.html = null; },
      get innerHTML() { return n.html ?? n.children.map((c) => c.innerHTML).join(""); },
      addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
      _$litPart$: { _$AI: (v) => { n.html = toHtml(v); } } };
    return n;
  }
  return node();
}
const it1 = { id: "qitem-20261208-0001", title: "Item one", state: "in-progress", stateWords: "In progress", open: true, assignee: { kind: "agent", address: "rosa@ship", name: "rosa" }, updatedAt: new Date().toISOString() };
const workCtx = (machines, { items = [], decisions = [], sent = [], reads = [] } = {}) => ({ href: (t) => JSON.stringify(t), lead: "lead@ship", has: (k) => k === "network",
  api: async (p) => { reads.push(p);
    return p.startsWith("/api/places/work/list") ? { ok: true, items } : p === "/api/studio/agents" ? { agents: [] } : p === "/api/places/machines/" ? machines
      : p === "/api/places/work/latest" ? { ok: true, items: [] } : p === "/api/places/work/tree" ? { ok: true, tree: { projects: [] } } : p === "/api/places/work/projects" ? { ok: true, projects: [] }
      : p === "/api/places/decisions/" ? { decisions } : p === "/api/studio/network/sent" ? { sent } : { ok: false, status: 404 }; } });
const count = (h) => (h.match(/data-fleet-work/g) ?? []).length;

test("Work with paired machines: the line once at the top of the section, above the view; no 'Nothing in flight' or Latest's empty line", async () => {
  const el = domEl();
  await workPlace.main(el, { view: "in-flight" }, workCtx(MACHINES), signal);
  assert.ok(el.innerHTML.startsWith('<p class="v2-none wk-note" role="note" data-fleet-work>'), el.innerHTML.slice(0, 200));
  assert.ok(el.innerHTML.includes(FLEET_WORK)); assert.equal(count(el.innerHTML), 1, "said once");
  assert.ok(!el.innerHTML.includes(IN_FLIGHT_EMPTY)); assert.doesNotMatch(el.innerHTML, /wk-empty|Nothing has happened yet/);
  // This machine's own items still show beneath it; another view in the same page keeps the one line.
  await workPlace.main(el, { view: "in-flight" }, workCtx(MACHINES, { items: [it1] }), signal);
  assert.equal(count(el.innerHTML), 1); assert.match(el.innerHTML, /<table class="or-table stack wk-table">/); assert.match(el.innerHTML, /Item one/);
});

test("Work with paired machines: the trust chart isn't drawn at all (its read isn't even made); without them it is, as before", async () => {
  const fleet = [], one = [];
  await workPlace.main(domEl(), { view: "in-flight" }, workCtx(MACHINES, { reads: fleet }), signal);
  assert.ok(!fleet.some((p) => p.startsWith("/api/places/trust/")), fleet.join(" "));
  await workPlace.main(domEl(), { view: "in-flight" }, workCtx(NONE, { reads: one }), signal);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(one.some((p) => p.startsWith("/api/places/trust/")), one.join(" "));
});

test("Work's other views don't carry the machines' work (In flight does), and none draws its empty-success line while paired: Decisions, Missions, Services, Sent", async () => {
  const views = [[{ view: "decisions" }, /No decisions yet/], [{ missions: "all" }, /No missions yet/], [{ services: "all" }, /No services yet/],
    [{ view: "sent-network" }, /You haven't sent anything to a network agent yet/]];
  for (const [route, emptyLine] of views) {
    const fleet = domEl();
    await workPlace.main(fleet, route, workCtx(MACHINES), signal);
    assert.equal(count(fleet.innerHTML), 0, JSON.stringify(route)); assert.doesNotMatch(fleet.innerHTML, emptyLine, JSON.stringify(route));
    const one = domEl();
    await workPlace.main(one, route, workCtx(NONE), signal);
    assert.equal(count(one.innerHTML), 0, JSON.stringify(route)); assert.match(one.innerHTML, emptyLine, JSON.stringify(route));
  }
});

test("Work with no paired machines, or a list that can't be read: as before, 'Nothing in flight' and no line", async () => {
  for (const machines of [NONE, { machines: [], why: "Your other machines couldn't be listed just now." }]) {
    const el = fakeEl({ innerHTML: "" });
    await workPlace.main(el, { view: "in-flight" }, workCtx(machines), signal);
    assert.ok(el.innerHTML.includes(IN_FLIGHT_EMPTY)); assert.doesNotMatch(el.innerHTML, /data-fleet-work|rig queue list/);
  }
});

test("Work's Latest: no empty-success line with paired machines; as before without; a partial or failed read still says so", () => {
  const ctx = { href: () => "/" };
  assert.match(toHtml(latest({ ok: true, items: [] }, ctx)), /Nothing has happened yet\./);
  assert.equal(toHtml(latest({ ok: true, items: [] }, ctx, { fleet: true })), "");
  assert.match(toHtml(latest({ ok: true, items: [], partial: true }, ctx, { fleet: true })), /couldn't be read just now/);
  assert.match(toHtml(latest({ ok: false, why: "The latest updates couldn't be read just now." }, ctx, { fleet: true })), /couldn't be read just now/);
});

// ---- Needs you ----
test("teamsElsewhere: from what Core's aggregate asked; never over a failed read; without coverage, when no question came from them", () => {
  const paired = MACHINES.machines;
  assert.equal(teamsElsewhere({ known: true, items: [], machinesCovered: [] }, paired), true, "no machine asked");
  assert.equal(teamsElsewhere({ known: true, items: [], machinesCovered: ["laptop"] }, paired), true, "the dock isn't asked");
  assert.equal(teamsElsewhere({ known: true, items: [], machinesCovered: ["laptop", "m-dock"] }, paired), false, "every paired machine asked");
  assert.equal(teamsElsewhere({ known: true, items: [], machinesCovered: null }, paired), false, "a failed read keeps its own line");
  assert.equal(teamsElsewhere({ known: true, items: [], machinesCovered: [] }, []), false, "no paired machines");
  assert.equal(teamsElsewhere({ known: true, items: [], machinesCovered: [] }, null), false, "the list couldn't be read");
  assert.equal(teamsElsewhere({ known: false, why: "x" }, paired), false);
  // An older host (no machinesCovered): a question from another machine shows its teams reach here; a permission prompt doesn't.
  assert.equal(teamsElsewhere({ known: true, items: [] }, paired), true);
  assert.equal(teamsElsewhere({ known: true, items: [{ id: "q", machine: "laptop", permission: { lead: "Run", command: "ls" } }] }, paired), true);
  assert.equal(teamsElsewhere({ known: true, items: [{ id: "q", machine: "laptop" }] }, paired), false);
});

const needsBody = (extra = {}) => ({ known: true, viewKey: "maya", items: [], counts: { current: 0 }, workstreams: [], unregistered: [], none: 0, canWrite: true, canAnswer: true, ...extra });
const needsCtx = (body, machines) => ({ api: async (p) => (p === "/api/places/machines/" ? machines : body), href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } });
const settle = () => new Promise((r) => setTimeout(r, 10));

test("Needs you with paired machines its read didn't ask: the line, beside (never instead of) an honest partial line", async () => {
  const e = fakeEl({ innerHTML: "" });
  await needs.main(e, { layer: "current", stream: "all" }, needsCtx(needsBody({ machinesCovered: [] }), MACHINES), signal); await settle();
  // The machines the read didn't ask are named (the fixture's two), so the person knows whose questions are missing.
  assert.match(e.innerHTML, /Questions your teams on Rosa's laptop and Dock ask you don't show here yet: this Studio isn't reading them from there\./, e.innerHTML);
  const part = fakeEl({ innerHTML: "" });
  await needs.main(part, { layer: "current", stream: "all" }, needsCtx(needsBody({ machinesCovered: [], partial: "Dock couldn't be checked just now, so its questions for you may be missing. Check again in a moment." }), MACHINES), signal); await settle();
  assert.match(part.innerHTML, /Needs you may be incomplete: Dock couldn't be checked just now/); assert.match(part.innerHTML, /Questions your teams on Rosa's laptop and Dock ask you don't show here yet/);
});

test("Needs you with a paired machine that isn't connected: said once, never as 'may be incomplete'", async () => {
  const e = fakeEl({ innerHTML: "" });
  await needs.main(e, { layer: "current", stream: "all" }, needsCtx(needsBody({ machinesCovered: ["laptop", "m-dock"], machinesOff: [{ name: "Dock", since: null }] }), MACHINES), signal); await settle();
  assert.equal((e.innerHTML.match(/Dock isn't connected yet, so questions from its teams show here once it is\./g) ?? []).length, 1, e.innerHTML);
  assert.doesNotMatch(e.innerHTML, /may be incomplete|couldn't be checked/);
});

test("Needs you with no paired machines, or every one asked: no line", async () => {
  for (const [body, machines] of [[needsBody({ machinesCovered: [] }), NONE], [needsBody({ machinesCovered: ["laptop", "m-dock"] }), MACHINES], [needsBody({ machinesCovered: null }), MACHINES]]) {
    const e = fakeEl({ innerHTML: "" });
    await needs.main(e, { layer: "current", stream: "all" }, needsCtx(body, machines), signal); await settle();
    assert.doesNotMatch(e.innerHTML, /don't reach this Studio yet|don't show here yet: this Studio isn't reading/);
  }
});

test("the server says which machines Core's aggregate asked: its hosts (answered or not), [] without the route, null when it failed", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-pages-")); t.after(() => { _closeStores(); _resetAgents(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cfg = { daemon: `http://f-${path.basename(dir)}`, dataDir: path.join(dir, "data"), daemonId: "d-fleet-pages", roots: { work: dir } };
  const daemonOf = (agg) => async (p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/attention") return { status: 200, body: { readAt: "x", perspective: { basis: "chosen-here" }, items: [], sources: [{ source: "queue", state: "available" }] } };
    if (u.pathname === "/api/queue/attention-aggregate") return agg;
    if (u.pathname === "/api/queue/list") return { status: 200, body: [] };
    return { status: 404, body: null };
  };
  const read = async (agg) => { const r = {}; _closeStores(); _resetAgents();
    await needsServer({ method: "GET", url: "http://x/api/places/needs/items" }, {}, { path: "items", viewer: { owner: true, entityId: "maya" }, daemon: daemonOf(agg), cfg: { ...cfg, dataDir: path.join(dir, `data-${Math.random()}`) },
      json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => "{}" });
    return r.body; };
  const asked = await read({ status: 200, body: { items: [], hosts: [{ hostId: "local", status: "ok" }, { hostId: "laptop", status: "ok" }, { hostId: "m-dock", status: "unreachable" }] } });
  assert.equal(asked.known, true); assert.deepEqual(asked.machinesCovered, ["laptop", "m-dock"], "home itself isn't another machine");
  assert.deepEqual((await read({ status: 404, body: null })).machinesCovered, [], "a Core without the aggregate asks no other machine");
  const failed = await read({ status: 502, body: null });
  assert.equal(failed.machinesCovered, null); assert.match(failed.partial, /couldn't be checked just now/, "its own honest line");
});

// ---- Files ----
const filesCtx = (roots, machines) => ({ workspace: "harbor-box", href: () => "/", api: async (p) => (p === "/api/places/machines/" ? machines : roots) });

test("Files with no folders here and paired machines: this machine's name and where the project files are", async () => {
  for (const roots of [{ roots: [] }, { ok: false, why: "No folders are shared on this machine.", none: true }]) {
    const el = fakeEl({});
    await filesPlace.main(el, { root: "", path: "" }, filesCtx(roots, MACHINES), signal);
    assert.match(el.innerHTML, /<p class="v2-sub">harbor-box shares no folders\. Your other machines' shared folders are listed under Machines\.<\/p>/, el.innerHTML);
  }
  assert.equal(FWORDS.noFoldersFleet("harbor-box"), "harbor-box shares no folders. Your other machines' shared folders are listed under Machines.");
});

test("Files on a paired machine: its folders through home's Core, read only; its own line when it shares none or can't be read; text only", async () => {
  const { machineRoot, filesUrl } = await import("../web/places/files/index.mjs");
  assert.deepEqual(machineRoot("m:laptop:work"), { machine: "laptop", folder: "work" });
  assert.deepEqual(machineRoot("m:laptop"), { machine: "laptop", folder: "" });
  for (const bad of ["work", "m:", "m:../x:y", "m:a:b:c"]) assert.equal(machineRoot(bad), null, bad);
  assert.equal(filesUrl("tree", "m:laptop:work", "src"), "/api/places/machinefiles/laptop/tree?root=m%3Alaptop%3Awork&path=src");
  assert.equal(filesUrl("roots", "m:laptop"), "/api/places/machinefiles/laptop/roots");
  assert.equal(filesUrl("read", "work", "a.md"), "/api/studio/files/read?root=work&path=a.md", "this machine's files as before");
  const reads = { "/api/places/machines/": MACHINES, "/api/places/machinefiles/laptop/roots": { roots: [{ id: "m:laptop:work", name: "work" }] },
    "/api/places/machinefiles/m-dock/roots": { ok: false, none: true, why: "Dock shares no folders. Its owner can share some with OPENRIG_FILES_ALLOWLIST on its OpenRig." },
    "/api/places/machinefiles/laptop/tree?root=m%3Alaptop%3Awork": { entries: [{ name: "plan.md", dir: false, size: 12, changed: "2026-12-09T04:00:00Z" }] },
    "/api/places/machinefiles/laptop/tree?root=m%3Alaptop%3Awork&path=plan.md": { ok: false, status: 404 },
    "/api/places/machinefiles/laptop/read?root=m%3Alaptop%3Awork&path=plan.md": { text: "hello", truncated: false } };
  const ctx = { workspace: "harbor-box", href: (t) => (t.file ? `/files/${encodeURIComponent(t.file.root)}/${t.file.path}` : "/"), api: async (p) => reads[p] ?? { ok: false, status: 404 } };
  const at = async (route) => { const inner = fakeEl({ querySelector: () => null }), el = fakeEl({ querySelector: () => inner }); await filesPlace.main(el, route, ctx, signal); return `${el.innerHTML}\n${inner.innerHTML}`; };
  const laptop = await at({ root: "m:laptop", path: "" });
  assert.match(laptop, /<h1 class="v2-title">Rosa's laptop<\/h1><p class="v2-sub">1 folder shared · read only here<\/p>/); assert.match(laptop, />work</);
  assert.match(await at({ root: "m:m-dock", path: "" }), /Dock shares no folders\. Its owner can share some with OPENRIG_FILES_ALLOWLIST on its OpenRig\./);
  const folder = await at({ root: "m:laptop:work", path: "" });
  assert.match(folder, /<a href="\/files\/m%3Alaptop\/">Rosa's laptop<\/a>[\s\S]*?<span aria-current="page">work<\/span>/, "crumbs: the machine's name, then the folder's");
  assert.match(folder, /plan\.md/);
  const file = await at({ root: "m:laptop:work", path: "plan.md" });
  assert.match(file, /Read only: change it on Rosa's laptop\./); assert.match(file, /href="\/api\/studio\/files\/raw\?root=m%3Alaptop%3Awork&amp;path=plan\.md" download="plan\.md"/, "Download, from that machine's bytes");
  assert.match(file, /<article class="doc">[\s\S]*?<p>hello<\/p>/, "its markdown, read through home's Core");
  reads["/api/places/machinefiles/laptop/tree?root=m%3Alaptop%3Awork&path=shot.png"] = { ok: false, status: 404 };
  const pic = await at({ root: "m:laptop:work", path: "shot.png" });
  assert.match(pic, /<img alt="shot\.png" src="\/api\/studio\/files\/raw\?root=m%3Alaptop%3Awork&amp;path=shot\.png"/, "shown here, from that machine's bytes"); assert.doesNotMatch(pic, /itself/);
});

test("Files with no paired machines keeps its line; a real refusal keeps its reason; folders shared here are listed as before", async () => {
  const none = fakeEl({});
  await filesPlace.main(none, { root: "", path: "" }, filesCtx({ roots: [] }, NONE), signal);
  assert.match(none.innerHTML, /<p class="v2-sub">No folders are shared on this machine\.<\/p>/);
  const refused = fakeEl({});
  await filesPlace.main(refused, { root: "", path: "" }, filesCtx({ ok: false, status: 403, why: "Only this machine's owner can open its files." }, MACHINES), signal);
  assert.match(refused.innerHTML, /Only this machine's owner can open its files\./); assert.doesNotMatch(refused.innerHTML, /Files here shows only/);
  const listed = fakeEl({});
  await filesPlace.main(listed, { root: "", path: "" }, filesCtx({ roots: [{ id: "work", name: "work" }] }, MACHINES), signal);
  assert.match(listed.innerHTML, /1 folder shared on this machine/); assert.doesNotMatch(listed.innerHTML, /Files here shows only/);
});

// ---- Sign-ins ----
const UNSET = { ok: false, status: 404, kind: SIGNIN_UNSET, why: "Not a Studio route." };   // as ctx.api passes the host's answer on
async function signins(reads, extra = {}) {
  const el = fakeEl(), c = new AbortController();
  const ctx = { workspace: "Harbor", ...extra, live: () => {}, href: () => "/", go: () => {}, api: async (p, init = {}) => (init.method === "POST" ? { ok: false } : reads[p] ?? { ok: false, status: 404, why: "Not a Studio route." }) };
  await accounts.main(el, {}, ctx, c.signal); c.abort();
  return el.innerHTML;
}
const unsetReads = (o = {}) => ({ "/api/signin": UNSET, "/api/signin/tailscale": UNSET, "/api/studio/agents": { agents: [] }, "/api/places/machines/": MACHINES, ...o });

test("Sign-ins not set up, with paired machines and no agents here: one line at the top, and no 'Couldn't check' anywhere", async () => {
  const h = await signins(unsetReads());
  assert.match(h, /<div class="or-notice" role="note" data-signin-unset>Sign-ins here are for Harbor, which runs no agents\. Your other machines' sign-ins are below; each signs in on its own machine\.<\/div>/);
  assert.equal((h.match(/data-signin-unset/g) ?? []).length, 1, "said once");
  assert.doesNotMatch(h, /Couldn't check|Try again/);
  for (const id of ["claude", "codex", "ts"]) assert.match(h, new RegExp(`id="acct-${id}"`), `${id}'s card is still there`);
});

test("Sign-ins not set up, otherwise (no paired machines, or agents here): the plain line; still no 'Couldn't check'", async () => {
  for (const o of [{ "/api/places/machines/": NONE }, { "/api/studio/agents": { agents: [{ id: "rosa@ship", name: "rosa" }] } }, { "/api/studio/agents": null }]) {
    const h = await signins(unsetReads(o));
    assert.match(h, /data-signin-unset>This Studio doesn't manage sign-ins: your agents use their own, on this computer\.<\/div>/);
    assert.doesNotMatch(h, /Couldn't check|Try again|runs no agents/);
    // Drawn, not just written: the cards under it say whose sign-in the agents use, and name no account they don't know.
    assert.match(h, /Your agents use Claude Code's own sign-in on this computer\. To change it, sign in again with \/login in Claude Code in a terminal\./);
    assert.match(h, /Your agents use Codex's own sign-in on this computer\. To change it, sign in again with codex login in a terminal\./);
    assert.doesNotMatch(h, /Your agents use this Claude account/);
  }
});

test("Sign-ins set up but the read failed: 'Couldn't check' stays, and no not-set-up line", async () => {
  const failed = { ok: false, status: 502, why: "This couldn't be loaded right now." };
  const h = await signins(unsetReads({ "/api/signin": failed, "/api/signin/tailscale": failed }));
  assert.match(h, /id="acct-claude"[\s\S]*Couldn't check this account just now\./); assert.match(h, /Try again/);
  assert.doesNotMatch(h, /data-signin-unset|aren't set up for this Studio/);
  assert.equal(signinUnset(failed), false); assert.equal(signinUnset({ ok: false, status: 404, why: "Not a Studio route." }), false, "a bare 404 is never read as not set up");
  assert.equal(runsNoAgents({ agents: [] }), true); assert.equal(runsNoAgents({ agents: [], unreadRigs: ["r1"] }), false); assert.equal(runsNoAgents(null), false);
});

test("the host answers /api/signin* with kind signin_unset only when it has no sign-in runtime", async (t) => {
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
  const h = await createHost(cfg, {}); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;
  for (const p of ["/api/signin", "/api/signin/tailscale"]) {
    const r = await fetch(`http://127.0.0.1:${s.address().port}${p}`);
    assert.equal(r.status, 404, p); assert.deepEqual(await r.json(), { ok: false, why: "Not a Studio route.", kind: SIGNIN_UNSET }, p);
  }
  const other = await fetch(`http://127.0.0.1:${s.address().port}/api/signinx`);
  assert.deepEqual(await other.json(), { ok: false, why: "Not a Studio route." }, "only the sign-in routes");
});

// ---- The header's network chooser ----
test("the chooser: never joined is 'No network'; a network connection that ended is 'Not connected' (Core's binding says which)", async () => {
  const HUB = "lead@ship@host-1a2b3c4d";
  const coreOf = (bindings) => createCoreNetwork({}, { get: async (p) => (p === "/api/network/bindings" ? { status: 200, body: bindings } : { status: 404, body: null }), lead: "lead@ship", log() {} });
  // No binding at all: the module says notSetUp, so the host's info carries no network and the chooser says "No network".
  const never = await coreOf([]).presence();
  assert.equal(never.notSetUp, true); assert.equal("ended" in never, false);
  assert.deepEqual(chooserOf({ list: null, hasNetwork: false, read: true }), { name: "", none: true, state: "" });
  // A binding Core still records, disconnected: it was on a network and that ended. The host's info says network: true, and the chooser
  // says "Not connected" (something broke), never "No network".
  const ended = await coreOf([{ id: "b1", hubSeat: HUB, networkId: "netharbor", localSession: "lead@ship", state: "disconnected", updatedAt: "2026-12-03T18:28:21Z" }]).presence();
  assert.equal(ended.ended?.state, "disconnected"); assert.equal(ended.notSetUp, undefined);
  assert.deepEqual(chooserOf({ list: null, hasNetwork: true, read: true }), { name: "Not connected", none: false, state: "off" });
});

// ---- The Agents sidebar's notes on a fleet primary ----
const NO_LEAD = { agents: [], why: "This app's agent isn't configured yet.", noLead: true };
const ENDED = { why: WHY.notActive, ended: { state: "disconnected", network: { id: "x" }, at: "2026-12-03T18:28:21Z" }, agents: [] };
const PAIRED = [{ machine: { id: "laptop", name: "Rosa's laptop" }, agents: [] }];
const notesOf = (o) => buildModel({ hereName: "Harbor", ...o }).notes;

test("a fleet primary (no lead here, machines paired): neither the no-lead line nor the ended-network line shows", () => {
  const n = notesOf({ roster: NO_LEAD, others: PAIRED, net: ENDED });
  assert.ok(!n.includes(NO_LEAD.why), n.join(" | ")); assert.ok(!n.some((x) => x.includes("network connection isn't active")), n.join(" | "));
});

test("a fleet primary whose own Core runs rigs it can't list says so with the step, never an empty machine", () => {
  const n = notesOf({ roster: { ...NO_LEAD, ownRigs: true }, others: PAIRED, net: ENDED });
  assert.ok(n.includes(LWORDS.ownUnlisted), n.join(" | ")); assert.match(LWORDS.ownUnlisted, /rig ps/);
  assert.ok(!n.includes(NO_LEAD.why), "still not the no-lead line");
  assert.ok(!notesOf({ roster: NO_LEAD, others: PAIRED, net: ENDED }).includes(LWORDS.ownUnlisted), "no own rigs: nothing to say");
});

test("otherwise every note stays: no paired machines, a lead (a real failed read), a network never joined is no note as before", () => {
  const alone = notesOf({ roster: NO_LEAD, others: [], net: ENDED });
  assert.ok(alone.includes(NO_LEAD.why)); assert.ok(alone.some((x) => x.includes("network connection isn't active")));
  const failed = notesOf({ roster: { agents: [], why: "This machine's agents could not be read completely." }, others: PAIRED, net: ENDED });
  assert.ok(failed.includes("This machine's agents could not be read completely.")); assert.ok(failed.some((x) => x.includes("network connection isn't active")));
  const unread = notesOf({ roster: { ...NO_LEAD, unreadRigs: [{ rig: "ship" }] }, others: PAIRED, net: { why: "The network couldn't be reached.", agents: [] } });
  assert.ok(unread.some((x) => /ship/.test(x)), "other notes stay"); assert.ok(unread.some((x) => x.includes("couldn't be reached")), "a network that can't be reached is still said");
  assert.deepEqual(notesOf({ roster: { agents: [] }, others: [], net: { why: WHY.none, notSetUp: true, agents: [] } }), [], "never joined: no network note");
});

test("the host marks the roster's why as the no-lead one only when this Studio has no lead", async (t) => {
  const serve = async (lead) => {
    const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead, customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
    const h = await createHost(cfg, {}); const s = http.createServer(h);
    await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.close(); h.close?.(); }); cfg.port = s.address().port;
    return (await fetch(`http://127.0.0.1:${s.address().port}/api/studio/agents`)).json();
  };
  const none = await serve(null);
  assert.ok(none.why, JSON.stringify(none)); assert.equal(none.noLead, true);
  const led = await serve("lead@ship");
  assert.equal("noLead" in led, false, JSON.stringify(led));
  assert.equal("ownRigs" in none, false, "a Core that can't be read claims no rigs");
});

test("the host says a no-lead Studio's own Core runs agents (its rigs' nodes), read once a minute; a rig with only a control record isn't one", async (t) => {
  let ps = 0, nodes = [{ nodeKind: "agent", canonicalSessionName: "build-a@shop", runtime: "claude-code" }];
  const fetchImpl = async (u) => { const p = new URL(String(u)).pathname;
    if (p === "/api/ps") { ps++; return Response.json([{ rigId: "r1", name: "shop" }]); }
    if (p === "/api/rigs/r1/nodes") return Response.json(nodes);
    return new Response("{}", { status: 404 }); };
  const cfg = { port: 0, daemon: "http://daemon.test", bearer: "", workspace: "Harbor", lead: null, customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
  const h = await createHost(cfg, { fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.close(); h.close?.(); }); cfg.port = s.address().port;
  const get = async () => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  const a = await get(); assert.equal(a.noLead, true); assert.equal(a.ownRigs, true, JSON.stringify(a));
  const n = ps; await get(); assert.equal(ps, n, "kept a minute");
  // A Core whose one rig holds a stopped control record and no agents: nothing is claimed.
  nodes = [{ nodeKind: "infrastructure", canonicalSessionName: "control@fleet-primary" }];
  const cfg2 = { ...cfg, port: 0 }, h2 = await createHost(cfg2, { fetchImpl }), s2 = http.createServer(h2);
  await new Promise((r) => s2.listen(0, "127.0.0.1", r)); t.after(() => { s2.close(); h2.close?.(); }); cfg2.port = s2.address().port;
  const b = await (await fetch(`http://127.0.0.1:${cfg2.port}/api/studio/agents`)).json();
  assert.equal(b.noLead, true); assert.equal("ownRigs" in b, false, JSON.stringify(b));
});

test("Sign-ins' sentence names the machine alone, never the sidebar's '<name> · your computer' marker inside it", () => {
  const src = fs.readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");
  assert.match(src, /W\.ledeAt\(hereName\(ctx\)\)/);
  assert.doesNotMatch(src, /W\.ledeAt\(headOf\(ctx\)\)/);
});

test("the machines Needs you didn't read are named, so a person knows whose questions are missing", async () => {
  const { machinesMissed } = await import("../web/places/needs/index.mjs");
  const { NWORDS } = await import("../web/places/needs/filters.mjs");
  const paired = [{ id: "laptop", name: "Maya's laptop" }, { id: "m-dock", name: "Unnamed machine", unnamed: true }, { id: "srv", name: "Build server" }];
  assert.deepEqual(machinesMissed({ machinesCovered: ["laptop"] }, paired), [null, "Build server"]);
  assert.deepEqual(machinesMissed({ machinesCovered: null }, paired), [], "a failed read: its own line already says so");
  const { missedIds } = await import("../web/places/needs/index.mjs");
  assert.deepEqual(missedIds({ machinesCovered: ["laptop"] }, paired), ["m-dock", "srv"], "what Show their questions here turns on, by id");
  assert.deepEqual(missedIds({ machinesCovered: null }, paired), []);
  assert.equal(NWORDS.feedOn, "Show their questions here");
  assert.equal(NWORDS.teamsOn(["Build server"]), "Questions your teams on Build server ask you don't show here yet: this Studio isn't reading them from there.");
  assert.equal(NWORDS.teamsOn([null, "Build server"]), "Questions your teams on Build server and one other machine ask you don't show here yet: this Studio isn't reading them from there.");
  assert.equal(NWORDS.teamsOn(["A", "B", null, null]), "Questions your teams on A, B and 2 other machines ask you don't show here yet: this Studio isn't reading them from there.");
});

test("the other machines' sign-ins: one section each in name order, all-signed collapsed, a waiting one open with its own Studio or the exact step", async () => {
  const SIGNINS = { ok: true, machines: [
    { id: "box-02", name: "BOX-02", state: "fresh", page: "https://box-02.example.test/studio", needs: [{ app: "claude", agents: [{ name: "lead", seat: "lead@a" }, { name: "qa", seat: "qa@a" }] }] },
    { id: "station-a", name: "Station A", state: "fresh", needs: [] },
    { id: "build", name: "Build VM", state: "fresh", ssh: "ssh -p 2222 user@build-vm", needs: [{ app: "codex", agents: [{ name: "impl", seat: "impl@b", attach: "tmux attach -t impl@b" }] }] },
    { id: "hv", name: "HV", state: "unreadable", needs: [] }] };
  const h = await signins(unsetReads({ "/api/places/signins/": SIGNINS }));
  assert.match(h, /data-fleet-waiting>Agents on 2 machines are waiting for a sign-in: <a class="or-link" href="#signin-m-box-02">BOX-02<\/a>, <a class="or-link" href="#signin-m-build">Build VM<\/a>\./);
  const order = ["signin-m-box-02", "signin-m-build", "signin-m-hv", "signin-m-station-a"].map((id) => h.indexOf(`id="${id}"`));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), `by name: ${order}`);
  assert.match(h, /<details class="card acct-machine" id="signin-m-station-a"[^>]*><summary><b>Station A<\/b> <span class="muted">· All signed in<\/span>/, "all signed in: one closed line");
  assert.match(h, /<details open class="card acct-machine" id="signin-m-box-02"[\s\S]*?Claude · 2 agents need it signed in[\s\S]*?href="https:\/\/box-02\.example\.test\/studio\/accounts"[^>]*>Sign in on BOX-02's Studio ↗/);
  assert.match(h, /id="signin-m-build"[\s\S]*?Codex · 1 agent needs it signed in[\s\S]*?On that machine: run <code class="mono" data-ssh>ssh -p 2222 user@build-vm<\/code>, then for each agent[\s\S]*?impl · <code class="mono" data-attach>tmux attach -t impl@b<\/code>/);
  assert.match(h, /HV couldn't be read just now, so its sign-ins aren't shown\./);
  assert.doesNotMatch(h, /signin-m-hv"[^>]*>[\s\S]{0,80}All signed in/, "an unread machine is never 'All signed in'");
});

test("signinsAt: an https page's own Sign-ins, under its path; anything else none", async () => {
  const { signinsAt } = await import("../web/places/accounts/fleet.mjs");
  assert.equal(signinsAt("https://box.example.test/"), "https://box.example.test/accounts");
  assert.equal(signinsAt("https://box.example.test/studio?x=1"), "https://box.example.test/studio/accounts");
  for (const bad of ["http://box", "javascript:alert(1)", "", null]) assert.equal(signinsAt(bad), null, String(bad));
});

test("Sign-ins: a machine with rigs unread names them and is never 'All signed in'; signinsAt drops any userinfo", async () => {
  const { fleetSigninsTpl, signinsAt } = await import("../web/places/accounts/fleet.mjs");
  const h = toHtml(fleetSigninsTpl({ ok: true, machines: [{ id: "half", name: "Half box", state: "partial", unread: ["lab"], needs: [] }] }));
  assert.match(h, /Agents in lab couldn't be read just now, so their sign-ins aren't shown\./); assert.doesNotMatch(h, /All signed in/);
  assert.equal(signinsAt("https://user:pw@box.example.test/s"), "https://box.example.test/s/accounts");
});

test("Sign-ins' top line: the agents are waiting, for one machine or several", async () => {
  const { FSWORDS: W } = await import("../web/places/accounts/fleet.mjs");
  assert.equal(W.waiting(1), "Agents on 1 machine are waiting for a sign-in:");
  assert.equal(W.waiting(2), "Agents on 2 machines are waiting for a sign-in:");
});

test("Files sidebar: paired machines in name order, each saying why its folders aren't listed from the status ctx.api keeps", async () => {
  const reads = { "/api/studio/files/roots": { roots: [] }, "/api/places/machines/": { machines: [{ id: "z", name: "Zed" }, { id: "a", name: "Alpha" }, { id: "m", name: "Mid" }] },
    "/api/places/machinefiles/z/roots": { ok: false, status: 409, why: "Zed's files need a newer OpenRig on this machine or on Zed." },
    "/api/places/machinefiles/a/roots": { ok: false, status: 503, why: "Alpha couldn't be reached just now." },
    "/api/places/machinefiles/m/roots": { ok: false, none: true, why: "Mid shares no folders." } };
  const el = fakeEl({ querySelector: () => null });
  await filesPlace.sidebar(el, { root: "", path: "" }, { workspace: "Harbor", href: (t) => `/files/${encodeURIComponent(t.file?.root ?? "")}`, api: async (p) => reads[p] ?? { ok: false, status: 404 } }, new AbortController().signal);
  const h = el.innerHTML, at = (k) => h.indexOf(`data-key="m:${k}"`);
  assert.ok(at("a") > 0 && at("a") < at("m") && at("m") < at("z"), "Alpha, Mid, Zed");
  assert.match(h, /data-key="m:z"[\s\S]*?needs a newer OpenRig/); assert.match(h, /data-key="m:a"[\s\S]*?not reachable/); assert.match(h, /data-key="m:m"[\s\S]*?no folders shared/);
  assert.doesNotMatch(h, /not read</);
});

test("an enrollment with no name reads the network Core's binding names (a collaborator on another person's Studio), never 'Your network'", () => {
  const c = (o) => chooserOf({ list: { networks: [] }, hasNetwork: true, read: true, bound: "Lilypad", ...o }).name;
  assert.equal(c({ networks: [{ id: "netb0", name: "", unnamed: true, connected: true }], boundId: "netb0" }), "Lilypad");
  assert.equal(c({ networks: [{ id: "netb0", name: "", unnamed: true, connected: true }] }), "Lilypad", "a binding without its id still names it");
  assert.equal(c({ networks: [{ id: "neta", name: "", unnamed: true, connected: true }], boundId: "netb0" }), "Your network", "another network keeps its own words");
  assert.equal(c({ networks: [{ id: "netb0", name: "Shop", connected: true }], boundId: "netb0" }), "Shop", "an enrollment's own name wins");
  assert.equal(c({}), "Lilypad", "no enrollments: the binding's name, as before");
  const host = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  // The bound network's id reaches the page (boundInfo, beside a desk's enrollment list too), bounded.
  assert.match(host, /networkBoundId: cn\.network\.id\.slice\(0, 64\)/);
});
