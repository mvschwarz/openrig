// Work's opening on a Studio with paired machines: the missions overview opens as soon as the tree names a project, without waiting for
// the recorded projects' scan (the tree answers in seconds; a cold scan of every machine's folders can take most of a minute).
// The scan is read once at a time, shared by whoever asks while it's out.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { makeRouter } from "../web/shell/router.mjs";
import work, { projectsRead } from "../web/places/work/index.mjs";

const router = makeRouter([work]);
let saved;
test.beforeEach(() => {
  saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}), createElement: () => ({}), head: { appendChild() {} }, addEventListener() {}, removeEventListener() {}, visibilityState: "visible" };
  globalThis.location = { pathname: "/work", search: "" }; globalThis.CSS = { escape: (s) => s };
});
test.afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });
function element() {
  const n = { style: {}, parentNode: null, children: [], html: null, ownerDocument: { createElement: () => element() },
    replaceChildren(...c) { for (const x of c) x.parentNode = n; n.children = c; n.html = null; },
    get innerHTML() { return n.html ?? n.children.map((c) => c.innerHTML).join(""); },
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
    _$litPart$: { _$AI: (v) => { n.html = toHtml(v); } } };
  return n;
}
const never = new Promise(() => {});
const studio = ({ treeProjects, projects }) => {
  const calls = [], navigations = [];
  const ctx = { href: router.href, has: () => false, go: (...a) => navigations.push(a), api: async (url) => { url = String(url); calls.push(url);
    if (url === "/api/places/machines/") return { machines: [{ id: "laptop", name: "Laptop" }] };
    if (url === "/api/places/work/tree") return { ok: true, tree: { projects: treeProjects.map((id) => ({ id })) } };
    if (url === "/api/places/work/projects") return projects;
    return { ok: false, status: 404 }; } };
  return { ctx, calls, navigations };
};

test("Work opens on the missions overview as soon as the tree names a project, never waiting on the projects scan", async () => {
  const s = studio({ treeProjects: ["openrig"], projects: never });   // the scan never answers
  await work.main(element(), router.parse("http://x/work").route, s.ctx, new AbortController().signal);
  assert.equal(s.navigations.length, 1); assert.match(String(s.navigations[0][0]), /missions/);
  assert.ok(!s.calls.includes("/api/places/work/projects"), "the tree decided: the scan wasn't asked for the opening");
});

test("a tree that names no project waits for the recorded projects (a fleet primary's projects are its machines')", async () => {
  const s = studio({ treeProjects: [], projects: { ok: true, projects: ["laptop:shop"] } });
  await work.main(element(), router.parse("http://x/work").route, s.ctx, new AbortController().signal);
  assert.equal(s.navigations.length, 1); assert.match(String(s.navigations[0][0]), /missions/);
  assert.equal(s.calls.filter((u) => u === "/api/places/work/projects").length, 1);
});

test("the projects scan is one read at a time: asks while it's out share it; once it lands the next ask reads afresh", async () => {
  let n = 0, release = () => {};
  const ctx = { api: (url) => { n += 1; return new Promise((r) => { release = () => r({ ok: true, projects: [String(n)] }); }); } };
  const a = projectsRead(ctx), b = projectsRead(ctx);
  assert.equal(n, 1, "one request for two asks"); release();
  assert.deepEqual(await a, await b);
  const c = projectsRead(ctx); assert.equal(n, 2, "a later ask reads again (nothing kept)"); release(); await c;
});

test("a standalone Studio opens its one library only when the current list (not a list kept from before a restart) names just it", async () => {
  const calls = [], navigations = [];
  const ctx = { href: router.href, has: () => false, go: (...a) => navigations.push(a), api: async (url) => { url = String(url); calls.push(url);
    if (url === "/api/places/machines/") return { machines: [] };
    if (url === "/api/places/work/projects") return { ok: true, projects: ["lib"], servedAt: "2026-12-25T19:00:00.000Z" };
    if (url === "/api/places/work/projects?join=1") return { ok: true, projects: ["lib", "other"] };
    if (url.includes("missions=1")) return { ok: true, project: "lib", library: true, missions: [] };
    if (url === "/api/places/work/tree") return { ok: true, tree: { projects: [] } };
    return { ok: false, status: 404 }; } };
  await work.main(element(), router.parse("http://x/work").route, ctx, new AbortController().signal);
  assert.ok(calls.includes("/api/places/work/projects?join=1"), "the current list was asked");
  assert.ok(!navigations.some((n) => /project[^&]*lib/.test(String(n[0]))), "two projects now: not the library's page");
});
