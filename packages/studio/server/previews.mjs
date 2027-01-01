// Preview what your team builds: the team's running development servers, found on this machine and kept by their WORKTREE.
// A person opens their team's work in Studio without learning a port: Studio looks for the loopback listeners whose process runs inside
// this Studio's work roots (the folders Files and Apps already use) under this Studio's own OS user, and names each by its project and
// git branch. A preview's identity is its worktree, never its port: a restart on another port is the same preview, a stopped one stays
// listed (Stopped) while its worktree exists, and two worktrees of one project stay two previews.
//
// The boundary (never a general proxy to the machine's services): only a listener whose process cwd is inside a work root and
// owned by this user; never this Studio's own ports, the daemon, the SDK or a provider; a request names a preview by id, never an address.
// The gateway (preview-gateway.mjs) proxies an id to its current loopback port, on a separate origin.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
// The id rule (web/places/apps/preview-id.mjs, shared with the pages): "<project>/<branch>".
import { PREVIEW_ID } from "../web/places/apps/preview-id.mjs";
export { PREVIEW_ID };
export const slug = (s, n) => String(s ?? "").toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, n) || "app";

// ---- the machine: loopback TCP listeners -> { port, pid } (Linux /proc, else lsof) ----

/** /proc/net/tcp{,6} LISTEN rows on a loopback or any-address bind: { port, inode, open? } (open: every address, so outside Studio too). */
export function parseProcNetTcp(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== "0A") continue;            // 0A = LISTEN
    const [addr, portHex] = f[1].split(":");
    const any = /^0+$/.test(addr), v4lo = addr === "0100007F", v6lo = addr === "00000000000000000000000001000000";
    if (!any && !v4lo && !v6lo) continue;                       // a LAN-only bind isn't reached on loopback
    // The address to dial: ::1 for an IPv6 loopback or IPv6 any-address bind, else 127.0.0.1.
    const host = v6lo || (any && addr.length === 32) ? "::1" : "127.0.0.1";
    out.push({ port: parseInt(portHex, 16), inode: f[9], ...(any ? { open: true } : {}), ...(host === "::1" ? { host } : {}) });
  }
  return out;
}

async function linuxListeners(uid) {
  const rows = ["/proc/net/tcp", "/proc/net/tcp6"].flatMap((f) => { try { return parseProcNetTcp(fs.readFileSync(f, "utf8")); } catch { return []; } });
  if (!rows.length) return [];
  const byInode = new Map(rows.map((r) => [r.inode, r]));
  const found = [];
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      if (fs.statSync(`/proc/${pid}`).uid !== uid) continue;   // this Studio's own user only
      for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
        const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
        const r = m && byInode.get(m[1]);
        if (r) found.push({ port: r.port, pid: Number(pid), ...(r.open ? { open: true } : {}), ...(r.host ? { host: r.host } : {}) });
      }
    } catch { /* gone, or not ours */ }
  }
  return found;
}

/** lsof -F output (p<pid> lines, then n<addr:port> lines) -> { port, pid, open? } on loopback or any-address (open). */
export function parseLsofListen(text) {
  const out = []; let pid = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n")) {
      const m = /^(\*|127\.0\.0\.1|\[::1\]|localhost|\[::\]):(\d+)$/.exec(line.slice(1));
      if (m && pid) out.push({ port: Number(m[2]), pid, ...(m[1] === "*" || m[1] === "[::]" ? { open: true } : {}), ...(m[1] === "[::1]" || m[1] === "[::]" ? { host: "::1" } : {}) });
    }
  }
  return out;
}

async function lsofListeners(uid) {
  try { const { stdout } = await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-u", String(uid), "-Fpn"], { timeout: 4000 }); return parseLsofListen(stdout); }
  catch (e) { return e?.stdout ? parseLsofListen(e.stdout) : []; }   // lsof exits 1 when nothing matches
}

/** lsof -Fpn output for cwd -> Map(pid -> cwd). */
export function parseLsofCwd(text) {
  const out = new Map(); let pid = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid && !out.has(pid)) out.set(pid, line.slice(1));
  }
  return out;
}
/** Every listener's working folder in ONE look (a busy desk has hundreds of listening processes: one lsof each took 10 s). */
async function cwdsOf(pids) {
  const out = new Map(), rest = [];
  for (const pid of pids) { try { out.set(pid, fs.readlinkSync(`/proc/${pid}/cwd`)); } catch { rest.push(pid); } }
  if (!rest.length) return out;
  try {
    const { stdout } = await run("lsof", ["-a", "-p", rest.join(","), "-d", "cwd", "-Fpn"], { timeout: 4000, maxBuffer: 4 << 20 });
    for (const [k, v] of parseLsofCwd(stdout)) out.set(k, v);
  } catch (e) { for (const [k, v] of parseLsofCwd(e?.stdout)) out.set(k, v); }   // lsof exits 1 when one pid has gone
  return out;
}

async function gitOf(dir) {
  try {
    const top = (await run("git", ["-C", dir, "rev-parse", "--show-toplevel"], { timeout: 3000 })).stdout.trim();
    const branch = (await run("git", ["-C", top, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 3000 })).stdout.trim();
    // The project: the main checkout's folder for a linked worktree (its common git dir's parent), else this one's.
    const common = path.resolve(top, (await run("git", ["-C", top, "rev-parse", "--git-common-dir"], { timeout: 3000 })).stdout.trim());
    return { top, branch: branch === "HEAD" ? "" : branch, repo: path.basename(path.dirname(common)), main: path.dirname(common) };
  } catch { return null; }
}

// The project's name: the worktree's package.json, else the main checkout's (one project across its worktrees), else the repo's folder.
const projectName = (top, repo, main) => {
  for (const dir of [top, main]) {
    if (!dir) continue;
    try { const n = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name; if (typeof n === "string" && n) return n.replace(/^@[^/]+\//, ""); } catch { /* none */ }
  }
  return repo || path.basename(top);
};

/** `ps -o pid=,command=` output -> Map(pid -> command line). */
export function parsePsCommands(text) {
  const out = new Map();
  for (const line of String(text ?? "").split("\n")) { const m = /^\s*(\d+)\s+(.*)$/.exec(line); if (m) out.set(Number(m[1]), m[2].trim()); }
  return out;
}
/** Every listener's command line in ONE look: /proc/<pid>/cmdline on Linux, else one `ps` for all of them. */
async function commandsOf(pids) {
  const out = new Map(), rest = [];
  for (const pid of pids) { try { out.set(pid, fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ")); } catch { rest.push(pid); } }
  if (!rest.length) return out;
  try { for (const [k, v] of parsePsCommands((await run("ps", ["-o", "pid=,command=", "-p", rest.join(",")], { timeout: 4000, maxBuffer: 4 << 20 })).stdout)) out.set(k, v); }
  catch (e) { for (const [k, v] of parsePsCommands(e?.stdout)) out.set(k, v); }   // ps exits 1 when one pid has gone
  return out;
}

/**
 * Which listener can be a preview: one whose command line LOOKS LIKE a team's dev server, and isn't anything else's (once a
 * worktree's dev server stopped, the team seat's own Claude Code listener, then a headless Chrome's DevTools port, both
 * started in the worktree, became "the app" and were served to another device). An allowlist, because a denylist always misses one:
 * - ALLOW: the command runs a known runtime, package runner or framework dev server (node, npm/pnpm/yarn/bun/deno, next/vite/astro/...,
 *   python, ruby/rails, php, hugo, go, cargo, dotnet, java), by the EXECUTABLE (the command's first word, its file name only), never a later word or a path fragment. A framework whose
 *   listening process retitles itself is named by that title (Next's child reads "next-server (v16.5.1)"), never admitted
 *   by its parent: an unknown command line under node or npm (an ssh -L or socat forward, a CDP browser) stays skipped;
 * - DENY on top: the agents and the runtime (claude, codex, gemini, opencode, aider, tmux, openrig), the browsers they drive (any
 *   --remote-debugging-*, agent-browser, Playwright), debuggers and inspectors (--inspect*, debugpy), language servers, MCP servers and
 *   notebook kernels: code-execution or control endpoints, never an app.
 * An unreadable command line is never admitted: the worktree reads Stopped until a dev server listens again.
 */
const DEV_EXE = /^\s*(?:\S*\/)?(?:next-server|node|nodejs|npm|npx|pnpm|pnpx|yarn|bun|bunx|deno|tsx|ts-node|nodemon|next|vite|nuxt|nuxi|astro|remix|webpack|webpack-dev-server|react-scripts|parcel|gatsby|expo|ng|ember|svelte-kit|vitepress|docusaurus|eleventy|http-server|serve|live-server|wrangler|python|python3|uvicorn|gunicorn|flask|hypercorn|daphne|ruby|rails|puma|rackup|bundle|php|hugo|jekyll|zola|go|air|cargo|trunk|dotnet|java|mvn|gradle)(?=\s|$)/i;
const NOT_AN_APP = /(?:^|[\s/])(?:claude|codex|gemini|opencode|aider|cursor-agent|tmux|openrig|agent-browser|debugpy|jupyter|jupyter-lab|jupyter-notebook|ipykernel|tsserver|pyright|pylsp|gopls|rust-analyzer)(?=\s|$)|@anthropic-ai\/claude-code\b|@openai\/codex\b|@google\/gemini-cli\b|\bagent-browser\b|\bms-playwright\b|(?:^|[\s/])playwright(?=\s|$)|--remote-debugging-(?:port|pipe)\b|(?:^|\s)--inspect(?:-brk|-port|-wait)?(?:=|\s|$)|(?:^|[\s/])[\w.@-]*(?:language-?server|langserver|lsp|mcp|mcp-server)(?=\s|$)|(?:^|[\s/])mcp-server-[\w.-]+(?=\s|$)|@modelcontextprotocol\/|\/code-server\/|(?:^|[\s/])code-server(?=\s|$)|-m\s+(?:jupyter|ipykernel\w*|debugpy|notebook)\b|\bipykernel_launcher\b|playwright\/cli(?:\.js)?\b|(?:^|\s)run-server(?=\s|$)/i;
export const isAgentProcess = (cmd) => typeof cmd !== "string" || !cmd.trim() || NOT_AN_APP.test(cmd);
export const isDevServer = (cmd) => typeof cmd === "string" && DEV_EXE.test(cmd) && !NOT_AN_APP.test(cmd);

/** The machine as it is now: [{ port, pid, cwd, cmd }]. probes: injectable for tests. */
export async function machineListeners({ uid = process.getuid?.() ?? -1, platform = process.platform, probes = {} } = {}) {
  const list = probes.listeners ? await probes.listeners(uid) : platform === "linux" ? await linuxListeners(uid) : await lsofListeners(uid);
  const pids = [...new Set(list.map((l) => l.pid))];
  const [cwds, cmds] = await Promise.all([(probes.cwdsOf ?? cwdsOf)(pids), (probes.commandsOf ?? commandsOf)(pids)]);
  return list.map((l) => ({ ...l, cwd: cwds.get(l.pid) ?? null, cmd: cmds.get(l.pid) ?? null }));
}

const within = (dir, roots) => {
  let real; try { real = fs.realpathSync(dir); } catch { return false; }
  return roots.some((r) => { let rr; try { rr = fs.realpathSync(r); } catch { return false; } return real === rr || real.startsWith(rr + path.sep); });
};

/**
 * The team's development servers now: one per worktree inside the roots, [{ id, project, branch, worktree, port }]. A worktree with several
 * listeners (a framework's second port) takes its lowest. never: ports that are this Studio's, the daemon's, the SDK's, providers'. Only a
 * listener that looks like a dev server (isDevServer): when the dev server stops, the worktree reads Stopped, never another listener.
 */
/**
 * Is this port a DevTools-protocol endpoint (a Chrome, Node or Deno inspector, however it was started or titled)? A loopback GET
 * /json/version, answered by every DevTools endpoint with JSON naming its Browser, V8-Version or webSocketDebuggerUrl (an
 * inspector turned on through NODE_OPTIONS has a plain "node …" command line). ONLY a positive answer counts: a timeout, an error, a 404 or
 * HTML means "not DevTools", so a dev server still compiling its first page is never marked Stopped by it.
 */
export function devtoolsProbe(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: "/json/version", timeout: timeoutMs, headers: { host: `localhost:${port}`, accept: "application/json" } }, (res) => {
      let body = ""; res.setEncoding("utf8");
      res.on("data", (c) => { if (body.length < 8192) body += c; });
      res.on("end", () => { let j = null; try { j = JSON.parse(body); } catch { /* not JSON */ }
        resolve(res.statusCode === 200 && !!j && typeof j === "object" && ["Browser", "V8-Version", "webSocketDebuggerUrl", "Protocol-Version"].some((k) => k in j)); });
      res.on("error", () => resolve(false));
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
  });
}
// One probe per process and port (every probe is a real request into the app): a restarted dev server (a new pid) is asked again,
// a running one never twice. Entries for processes that are gone are dropped on each look.
const probed = new Map();

export async function discover({ roots = [], never = [], listeners, git = gitOf, probe = devtoolsProbe } = {}) {
  const skip = new Set(never.filter(Number.isInteger));
  const byTop = new Map();
  const candidates = (listeners ?? []).filter((l) => l.cwd && !skip.has(l.port) && isDevServer(l.cmd) && within(l.cwd, roots));
  const live = new Set((listeners ?? []).map((l) => `${l.pid}:${l.port}`));
  for (const k of probed.keys()) if (!live.has(k)) probed.delete(k);
  await Promise.all(candidates.map(async (l) => { const k = `${l.pid}:${l.port}`; if (!probed.has(k)) probed.set(k, probe(l.host ?? "127.0.0.1", l.port)); }));
  for (const l of candidates) {
    if (await probed.get(`${l.pid}:${l.port}`)) continue;   // a DevTools endpoint: never a preview
    const g = await git(l.cwd);
    if (!g || !within(g.top, roots)) continue;
    const have = byTop.get(g.top), open = !!(l.open || have?.open);
    if (!have || l.port < have.port) byTop.set(g.top, { ...g, port: l.port, open, host: l.host ?? "127.0.0.1" }); else have.open = open;
  }
  return [...byTop.values()].map((g) => {
    const project = projectName(g.top, g.repo, g.main);
    return { project, branch: g.branch || path.basename(g.top), worktree: g.top, port: g.port, ...(g.host === "::1" ? { host: "::1" } : {}), ...(g.open ? { open: true } : {}), base: `${slug(project, 40)}/${slug(g.branch || path.basename(g.top), 60)}` };
  });
}

// ---- the registry: dataDir/previews.json, keyed by id; a worktree keeps its id ----

/**
 * The registry over a data folder: refresh(found) merges what's running now and returns the list with states; get(id); forget(id).
 * Ids are "<project>/<branch>" (the agent's documented link: /apps/preview/<id>); a second worktree with the same pair gets "-2".
 */
/**
 * The one preview an agent's link MEANT when its id isn't one Studio knows: agents sometimes name the project by the worktree's FOLDER
 * (shed-app-tidy/tidy for shed-app/tidy). Exactly one preview whose branch segment matches and whose worktree
 * folder (or project) slugs to the link's first segment; none or several: null (never a guess between two worktrees).
 */
export function previewMeant(list, id) {
  const [x, b] = String(id ?? "").split("/");
  if (!x || !b) return null;
  const hits = (list ?? []).filter((p) => String(p.id).split("/")[1] === b
    && (slug(path.basename(String(p.worktree ?? "")), 40) === x || slug(p.project, 40) === x));
  return hits.length === 1 ? hits[0] : null;
}

export function registry(dataDir, { now = () => Date.now() } = {}) {
  const file = dataDir ? path.join(dataDir, "previews.json") : null;
  const read = () => { try { const j = JSON.parse(fs.readFileSync(file, "utf8")); return j && typeof j.previews === "object" ? j.previews : {}; } catch { return {}; } };
  const write = (all) => { if (!file) return; fs.mkdirSync(dataDir, { recursive: true }); const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify({ previews: all }, null, 2), { mode: 0o600 }); fs.renameSync(tmp, file); };
  let mem = null;
  const all = () => (mem ??= read());
  return {
    refresh(found) {
      const cur = all(), t = now(), seen = new Set();
      // An entry kept under an id of an older form (the "~" ids) is re-keyed: its worktree gets today's id.
      for (const k of Object.keys(cur)) if (!PREVIEW_ID.test(k)) delete cur[k];
      for (const f of found) {
        let id = Object.keys(cur).find((k) => !cur[k].gone && cur[k].worktree === f.worktree);
        if (!id) { id = f.base; for (let n = 2; cur[id] && (cur[id].gone || cur[id].worktree !== f.worktree); n++) id = `${f.base}-${n}`; }
        cur[id] = { ...cur[id], project: f.project, branch: f.branch, worktree: f.worktree, port: f.port, host: f.host ?? "127.0.0.1", open: f.open === true, seenAt: t };
        seen.add(id);
      }
      for (const [id, p] of Object.entries(cur)) if (!p.gone && !fs.existsSync(p.worktree) && !seen.has(id)) p.gone = true;
      mem = cur; write(cur);
      return Object.entries(cur).filter(([, p]) => !p.forgotten).map(([id, p]) => ({ id, project: p.project, branch: p.branch, worktree: p.worktree,
        state: seen.has(id) ? "running" : p.gone ? "removed" : "stopped", ...(seen.has(id) ? { port: p.port, host: p.host ?? "127.0.0.1", ...(p.open ? { open: true } : {}) } : {}), seenAt: p.seenAt }));
    },
    get(id) { const p = all()[id]; return p && !p.forgotten ? { id, ...p } : null; },
    forget(id) {
      const cur = all(); if (!cur[id] || cur[id].forgotten) return false;
      // Keep the identity reserved: a new worktree must never inherit this preview's app-cookie namespace.
      cur[id].gone = cur[id].forgotten = true; mem = cur; write(cur); return true;
    },
  };
}
