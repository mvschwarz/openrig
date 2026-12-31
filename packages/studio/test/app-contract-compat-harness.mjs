// The harness for app-contract-compat.test.mjs: the real Studio SDK runtime, a Core Studio host in front of it, the three ways an app's
// calls can arrive, and a small matcher for the contract's response shapes. The cells themselves live in the test file, as data.
//
// The runtime is the one Core's CLI installs (@openrig/studio, app/serve-studio.mjs), spawned the way the SDK's own HTTP tests spawn it:
//   node <sdk>/app/serve-studio.mjs --port <free port> --fixtures <tmp>/fixtures --surfaces <tmp>/surfaces
// with every OPENRIG_STUDIO_* variable removed from its environment, so nothing on the machine (an identity header, an annotations file,
// another overlay) changes what it answers. <tmp>/surfaces is a consumer overlay (the SDK's own registration seam): a surfaces.json with
// one row per app and each app's page beside it, so nothing is ever written into the installed package.
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, inspect } from "node:util";
import { createHost } from "../server/host.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");

export const KEY = "k-0123456789abcdef0123456789abcdef";
export const SEAT = "dev-impl@team";
export const RIG = "cafe";
/** The apps registered on both sides: rows in the runtime's overlay, and apps in Core's catalog (so the agent path admits them). */
export const APPS = ["quickstart", "rig-architect", "observatory", "context-architect"];
export const pageOf = (id) => `<!doctype html><html><head><meta charset="utf-8"><title>${id}</title></head><body data-app="${id}">${id} fixture page</body></html>\n`;

// ---------------------------------------------------------------------------------------------------------------- finding the runtime

/** Where the installed SDK runtime is: OPENRIG_STUDIO_SDK_DIR when set (a folder holding app/serve-studio.mjs, e.g. an SDK checkout),
 *  else @openrig/studio as Node would resolve it from packages/cli, the repo root or this package, inside this repo only (never a stray
 *  global install). Returns { dir, serve, version } or { missing: why }. */
export function findRuntime(env = process.env) {
  const tried = new Set();
  const at = (dir) => {
    const serve = path.join(dir, "app", "serve-studio.mjs");
    tried.add(serve);
    if (!fs.existsSync(serve)) return null;
    let version = null;
    try { version = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version ?? null; } catch { /* unknown */ }
    return { dir, serve, version };
  };
  if (env.OPENRIG_STUDIO_SDK_DIR) {
    const dir = path.resolve(env.OPENRIG_STUDIO_SDK_DIR);
    return at(dir) ?? { missing: `OPENRIG_STUDIO_SDK_DIR is ${dir}, which has no app/serve-studio.mjs` };
  }
  for (const from of [path.join(REPO, "packages", "cli", "package.json"), path.join(REPO, "package.json"), path.join(HERE, "..", "package.json")]) {
    let dirs = [];
    try { dirs = createRequire(from).resolve.paths("@openrig/studio") ?? []; } catch { dirs = []; }
    for (const d of dirs) {
      if (!(d + path.sep).startsWith(REPO + path.sep)) continue;
      const found = at(path.join(d, "@openrig", "studio"));
      if (found) return found;
    }
  }
  return { missing: `@openrig/studio isn't installed in this repo (looked for ${[...tried].join(", ")}); run npm ci, or set OPENRIG_STUDIO_SDK_DIR` };
}

// ---------------------------------------------------------------------------------------------------------------- the runtime and the host

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = /** @type {net.AddressInfo} */ (s.address()); s.close(() => resolve(port)); });
});

/** Spawns the real runtime once, with the apps registered through its consumer overlay. */
export async function startRuntime(rt, { apps = APPS } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "app-contract-compat-"));
  const overlay = path.join(tmp, "surfaces"), fixtures = path.join(tmp, "fixtures");
  fs.mkdirSync(overlay);
  fs.writeFileSync(path.join(overlay, "surfaces.json"), JSON.stringify({
    surfaces: apps.map((id) => ({ id, name: id, glyph: "▲", path: `/surfaces/${id}.html`, hint: `${id} (test fixture)` })),
  }, null, 2));
  for (const id of apps) fs.writeFileSync(path.join(overlay, `${id}.html`), pageOf(id));
  // The runtime watches its fixtures folder; a copy keeps it off the installed package entirely.
  if (fs.existsSync(path.join(rt.dir, "fixtures"))) fs.cpSync(path.join(rt.dir, "fixtures"), fixtures, { recursive: true });
  else fs.mkdirSync(fixtures);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OPENRIG_STUDIO_")));
  const port = await freePort();
  const args = [rt.serve, "--port", String(port), "--fixtures", fixtures, "--surfaces", overlay];
  const proc = spawn(process.execPath, args, { cwd: tmp, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  proc.stdout.on("data", (d) => { log += d; });
  proc.stderr.on("data", (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  let contract = null;
  for (;;) {
    try {
      const r = await fetch(`${base}/api/contract`);
      contract = await r.json();
      if (r.ok) break;
    } catch { /* not up yet */ }
    if (proc.exitCode !== null || proc.signalCode !== null || Date.now() > deadline) {
      proc.kill();
      throw new Error(`the SDK runtime never came up (node ${args.map((a) => JSON.stringify(a)).join(" ")}):\n${log}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    base, args, contract, log: () => log,
    stop: async () => {
      // A runtime that already exited, from a signal too (exitCode stays null then), has no exit left to wait for.
      if (proc.exitCode === null && proc.signalCode === null) { proc.kill(); await once(proc, "exit").catch(() => {}); }
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

/** A Core Studio host (createHost) in front of the runtime: the daemon's key, and a fake Core whose /api/ps and the rig's nodes report
 *  one live seat. Core's own reads are the only thing faked; the host reaches the runtime with real HTTP. */
export async function startHost(sdkRuntime, { apps = APPS, live = [SEAT] } = {}) {
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (u, init) => {
    const s = String(u);
    if (s.startsWith(sdkRuntime)) return fetch(u, init);
    const p = new URL(s).pathname;
    if (p === "/api/ps") return json([{ rigId: RIG }]);
    if (p === `/api/rigs/${RIG}/nodes`) return json(live.map((canonicalSessionName) => ({ canonicalSessionName, sessionStatus: "running" })));
    return json({}, 404);
  };
  const cfg = {
    port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Cafe", lead: null, owner: { name: "Owner" }, writes: true,
    appsRoot: null, roots: {}, origins: [], dataDir: null, studioDir: null, sdkRuntime, daemonKey: KEY,
    apps: apps.map((id) => ({ id, frame: `/surfaces/${id}.html` })),
  };
  const server = http.createServer(await createHost(cfg, { fetchImpl }));
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  cfg.port = /** @type {net.AddressInfo} */ (server.address()).port;
  const base = `http://127.0.0.1:${cfg.port}`;
  return { base, origin: base, stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r(undefined)); }) };
}

// ---------------------------------------------------------------------------------------------------------------- the three paths

export const PATHS = Object.freeze({
  straight: "straight to the SDK runtime",
  page: "through Core's Studio, as its page",
  agent: "through Core's agent path",
});

const encode = (body) => (body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
const queryOf = (query) => (query && Object.keys(query).length ? `?${new URLSearchParams(query)}` : "");
async function call(url, init) {
  const r = await fetch(url, init);
  const text = await r.text();
  let body = text;
  try { body = JSON.parse(text); } catch { /* not JSON: the text */ }
  return { status: r.status, body };
}

/** One request, sent the way each path sends it.
 *  - straight: the runtime's own port, as the SDK's HTTP tests call it.
 *  - page: Core's Studio port, as a browser page on that Studio calls it (a write carries the Studio's own Origin and JSON; a read
 *    carries no Origin, as a same-origin browser GET doesn't).
 *  - agent: POST|GET /api/studio/agent-write/<app>/<verb> with the daemon's key and a live seat, and no Origin (what the daemon sends
 *    when an agent runs rig studio drive|focus|annotate).
 *  A request with `raw` (a path such as /surfaces/x.html) is a plain GET of that path on the runtime or on the Studio. */
export function sender({ runtime, host }) {
  return async (pathName, { app, verb, method, query, body, raw }) => {
    const write = method !== "GET" && method !== "HEAD";
    if (raw) return call(`${pathName === "straight" ? runtime.base : host.base}${raw}`, { method: "GET" });
    if (pathName === "straight") {
      return call(`${runtime.base}/api/${verb}${queryOf(query)}`, { method, headers: write ? { "content-type": "application/json" } : {}, body: encode(body) });
    }
    if (pathName === "page") {
      return call(`${host.base}/api/${verb}${queryOf(query)}`, {
        method, headers: write ? { "content-type": "application/json", origin: host.origin } : {}, body: encode(body),
      });
    }
    return call(`${host.base}/api/studio/agent-write/${app}/${verb}${queryOf(query)}`, {
      method,
      headers: { "x-openrig-daemon-key": KEY, "x-openrig-session": SEAT, ...(write ? { "content-type": "application/json" } : {}) },
      body: encode(body),
    });
  };
}

// ---------------------------------------------------------------------------------------------------------------- matching

const MATCHER = Symbol("matcher");
/** @param {string} label @param {(actual: any, names: Record<string, any>) => true | string} test */
const matcher = (label, test) => ({ [MATCHER]: true, label, test });
const isMatcher = (v) => Boolean(v && typeof v === "object" && v[MATCHER]);
const isPlain = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v) && !isMatcher(v));
const show = (v) => inspect(v, { depth: 6, breakLength: Infinity });

export const ANY = matcher("anything", (a) => a !== undefined || "missing");
export const STR = matcher("a non-empty string", (a) => (typeof a === "string" && a.length > 0) || `not a non-empty string: ${show(a)}`);
export const BOOL = matcher("a boolean", (a) => typeof a === "boolean" || `not a boolean: ${show(a)}`);
export const INT = matcher("a whole number", (a) => (Number.isInteger(a) && a >= 0) || `not a whole number: ${show(a)}`);
export const POSINT = matcher("a positive whole number", (a) => (Number.isInteger(a) && a > 0) || `not a positive whole number: ${show(a)}`);
export const ISO = matcher("an ISO timestamp", (a) => (typeof a === "string" && /^\d{4}-\d\d-\d\dT/.test(a) && !Number.isNaN(Date.parse(a))) || `not an ISO timestamp: ${show(a)}`);

const named = (names, name) => {
  if (!Object.hasOwn(names, name)) throw new Error(`the cell compares with "${name}" before any step named it`);
  return names[name];
};
/** The value called `name`: its first sighting must satisfy `inner` and is remembered; every later sighting must equal it. */
export const the = (name, inner = ANY) => matcher(`the value named ${name}`, (a, names) => {
  if (Object.hasOwn(names, name)) return isDeepStrictEqual(names[name], a) || `expected ${name} = ${show(names[name])}, got ${show(a)}`;
  const ok = inner.test(a, names);
  if (ok !== true) return ok;
  names[name] = a;
  return true;
});
export const above = (name) => matcher(`greater than ${name}`, (a, names) => (typeof a === "number" && a > named(names, name)) || `expected more than ${name} (${names[name]}), got ${show(a)}`);
export const below = (name) => matcher(`less than ${name}`, (a, names) => (typeof a === "number" && a < named(names, name)) || `expected less than ${name} (${names[name]}), got ${show(a)}`);
export const differs = (name) => matcher(`not ${name}`, (a, names) => (a !== undefined && !isDeepStrictEqual(a, named(names, name))) || `expected something other than ${name} (${show(names[name])})`);
export const all = (...ms) => matcher(ms.map((m) => m.label).join(" and "), (a, names) => { for (const m of ms) { const r = m.test(a, names); if (r !== true) return r; } return true; });
/** An object holding at least these keys (each matched exactly); other keys are allowed. For reports like /api/contract. */
export const like = (shape) => matcher("an object with at least these fields", (a, names) => {
  if (!isPlain(a)) return `not an object: ${show(a)}`;
  const errs = Object.entries(shape).flatMap(([k, v]) => compare(a[k], v, names, k));
  return errs.length ? errs.join("; ") : true;
});
export const contains = (items) => matcher("a list holding these", (a) => (Array.isArray(a) && items.every((i) => a.some((x) => isDeepStrictEqual(x, i)))) || `expected a list holding ${show(items)}, got ${show(a)}`);
/** A value resolved from an earlier step when the request is sent (a marker for ?since=, a gen for ?applied=). */
export const ref = (name) => ({ [MATCHER]: true, ref: name });

/** Every difference between `actual` and `expected`. Objects must have exactly the expected keys: an extra field is a shape change. */
export function compare(actual, expected, names, at = "") {
  if (isMatcher(expected)) { const r = expected.test(actual, names); return r === true ? [] : [`${at}: ${r}`]; }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${at}: expected a list, got ${show(actual)}`];
    if (actual.length !== expected.length) return [`${at}: expected ${expected.length} items, got ${actual.length}: ${show(actual)}`];
    return expected.flatMap((e, i) => compare(actual[i], e, names, `${at}[${i}]`));
  }
  if (isPlain(expected)) {
    if (!isPlain(actual)) return [`${at}: expected an object, got ${show(actual)}`];
    const extra = Object.keys(actual).filter((k) => !Object.hasOwn(expected, k));
    const errs = extra.length ? [`${at}: unexpected field(s) ${extra.join(", ")} = ${show(Object.fromEntries(extra.map((k) => [k, actual[k]])))}`] : [];
    return [...errs, ...Object.entries(expected).flatMap(([k, v]) => compare(actual[k], v, names, at ? `${at}.${k}` : k))];
  }
  return Object.is(actual, expected) ? [] : [`${at}: expected ${show(expected)}, got ${show(actual)}`];
}

const resolve = (v, names) => {
  if (v && typeof v === "object" && v[MATCHER] && "ref" in v) return named(names, v.ref);
  if (Array.isArray(v)) return v.map((x) => resolve(x, names));
  if (isPlain(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x, names)]));
  return v;
};

// ---------------------------------------------------------------------------------------------------------------- what Core adds, by design

/** The expected answer on the agent path, from the contract's: exactly what Core's agent path adds, and nothing else.
 *  - every write records the seat as `by`: a drive op carries `by: <seat>` (the runtime keeps it, as it keeps any op field), and the
 *    focus record's `by` is the seat whatever the body said;
 *  - a mark new to the board that's an agent's (`source: "agent"`) gets the seat, whatever `by` it carried; a person's carries none;
 *  - a seat's write replaces only that seat's own marks: every other stored mark stays as stored. Each cell starts on an empty board, so
 *    this shows only where a cell writes the same scope twice on the agent path, and that cell states its answer in onAgentPath;
 *  - a drive with no `surface` goes to the app's own surface (the cell states that answer itself, in onAgentPath, because a refusal
 *    becomes an acceptance);
 *  - a board read answers the board as stored (every mark on it, each agent mark with its seat); with no scope it reads the app's own
 *    board (its surface id), where the contract's runtime answers an empty one: that cell states its answer in onAgentPath.
 *  `via` is where the request went: "agent", or "straight" for a step that reads stored state straight from the runtime. Either way,
 *  what the agent stored carries the seat. */
export function coreAdds(expected, { via, verb, method }) {
  if (!expected || expected.status !== 200 || !isPlain(expected.body)) return expected;
  const body = { ...expected.body };
  if (verb === "drive" && isPlain(body.op)) body.op = { ...body.op, by: SEAT };
  if (verb === "focus" && isPlain(body.focus)) body.focus = { ...body.focus, by: SEAT };
  if (verb === "annotations" && Array.isArray(body.records)) {
    // A host that knows the caller sets `by` (contract/annotations.md): on a board each cell starts empty, every mark is new, and every
    // new mark on Core's agent path is the seat's (source agent, `by` the seat), whatever source or `by` it carried.
    body.records = body.records.map((r) => {
      if (!isPlain(r)) return r;
      const { by: _sent, ...rest } = r;
      return { ...rest, source: "agent", by: SEAT };
    });
  }
  return { ...expected, body };
}

// ---------------------------------------------------------------------------------------------------------------- running a cell

/** Runs one cell on one path: each step is sent (through that path, or straight to the runtime for `via: "runtime"`), and its answer
 *  must match the step's expectation (the contract's; on the agent path, with Core's additions). A step with no expectation is setup
 *  and must only succeed. Throws with every difference and the answer itself. */
export async function runCell(cell, pathName, send) {
  const names = {};
  // Every path starts on an empty board for each scope this cell writes: the paths share one runtime, and a host stamps `by` only on a
  // mark new to the stored board (it keeps a held mark's stored `by`, or its absence), so a board left by an earlier path would change it.
  for (const step of cell.steps) {
    const scope = step.verb === "annotations" && step.body && typeof step.body === "object" ? resolve(step.body, names)?.scope : null;
    if (typeof scope === "string" && scope) await send("straight", { app: cell.app, verb: "annotations", method: "POST", body: { scope, records: [] } });
  }
  for (const [i, step] of cell.steps.entries()) {
    const via = step.via === "runtime" ? "straight" : pathName;
    const req = { app: step.app ?? cell.app, verb: step.verb, raw: step.raw, query: resolve(step.query, names), body: resolve(step.body, names) };
    req.method = step.method ?? (req.body === undefined ? "GET" : "POST");
    let expected = step.expect;
    if (pathName === "agent") {
      const fills = via === "agent" && step.verb === "drive" && (req.method === "POST" ? !(isPlain(req.body) && typeof req.body.surface === "string") : !req.query?.surface);
      if (fills && !step.onAgentPath && isPlain(req.body ?? {})) throw new Error(`${cell.name}, step ${i + 1}: a drive with no surface needs onAgentPath (Core fills the app's surface)`);
      if (step.onAgentPath) expected = step.onAgentPath;
      if (!step.raw) expected = coreAdds(expected, { via, verb: step.verb, method: req.method });
    }
    const got = await send(via, req);
    const label = `step ${i + 1} (${req.method} ${step.raw ?? step.verb}${via !== pathName ? ", read straight from the runtime" : ""})`;
    const errs = expected === undefined
      ? (got.status >= 200 && got.status < 300 ? [] : [`setup answered ${got.status}: ${show(got.body)}`])
      : compare(got, expected, names);
    if (errs.length) throw new Error(`${label}:\n  ${errs.join("\n  ")}\n  the answer: ${show(got)}`);
  }
}
