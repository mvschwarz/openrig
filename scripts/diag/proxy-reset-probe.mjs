// Diagnostic only, for one manual macOS run on a branch. A proxied HTTPS daemon request sometimes fails there with
// "socket hang up" (ECONNRESET); this records which endpoint closed or reset first. It shares no code with the test
// fixture: its own self-signed certificate (the system openssl, the fixture's arguments), trusted only through
// NODE_EXTRA_CA_CERTS on its own process, its own HTTPS target and its own CONNECT relay, and four clients:
//   C1  DaemonClient from the built packages/cli, with SANDBOX_RUNTIME=1 and the proxy variables the test sets
//   C2a https-proxy-agent (the copy packages/cli resolves) with https.request, keepAlive: true, one agent per request
//   C2b the same with keepAlive: false
//   C3  raw Node: an http(s) CONNECT request, tls.connect({ socket }), then one HTTP/1.1 request written by hand
//   C1-split, C3-split  C1 and C3 from a process of their own, a fresh one per iteration, while the target and the
//       proxy stay in the worker: the test's shape, whose fixture serves from the Vitest worker while its DaemonClient
//       runs in a spawned child. Both processes log to the one file; process.hrtime.bigint() is system-wide on macOS, so
//       the server's events are matched to the client's requests by time (each child's events are checked to fall
//       between its spawn and its exit).
// Usage: node scripts/diag/proxy-reset-probe.mjs --arm NAME --out DIR [--modes target,both]
//          [--clients C1,C2a,C2b,C3,C1-split,C3-split] [--iterations N | --pc N] [--spacing-ms N] [--node-debug]
//          [--cli-dir packages/cli]
// Each iteration is the test's sequence: two clients (5000 ms, then 405000 ms), each GET /healthz, GET /read, POST /write.
// Events go to DIR/NAME.jsonl, each timed with process.hrtime.bigint(); a summary goes to stdout and DIR/NAME.summary.json.
// --pc N: positive controls instead of plain iterations, N per kind: the target, the proxy's client leg or the proxy's
// upstream leg resets one tunnel with socket.resetAndDestroy() once the target has the request (in a split run: the
// Nth request the target receives).
// --spacing-ms N: a fixed pause between iterations, so a fixed count spans a longer run.
// Exit: 0 every request answered (with --pc: every control classed as injected), 1 not, 2 the instrument itself failed.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "../..");
const AUTH = "Bearer probe-fixed-fake";
const SEQUENCE = [5000, 405000].flatMap((timeoutMs, inst) =>
  [["GET", "/healthz"], ["GET", "/read"], ["POST", "/write"]].map(([method, url]) => ({ inst, timeoutMs, method, url })));
const PC_KINDS = ["target", "proxy-client", "proxy-upstream"];
const PC_SEQ = [0, 4, 2]; // the request of the sequence each repetition resets: /healthz, the second /read, /write
const EXPECTED = { target: "a", "proxy-upstream": "b", "proxy-client": "c" };
const CLASS = { a: "target side", b: "proxy, upstream leg", c: "proxy, client leg", d: "client only" };
const LEG_EVENTS = ["error", "end", "close"];
const CLIENTS = ["C1", "C2a", "C2b", "C3", "C1-split", "C3-split"];
const pcOf = (pc, iter) => (pc ? { kind: PC_KINDS[Math.floor(iter / pc)], seq: PC_SEQ[(iter % pc) % PC_SEQ.length] } : undefined);
const now = () => process.hrtime.bigint();
const scrub = (text) => String(text).split(REPO).join("<repo>");
const errFields = (e) => ({ name: e?.name, code: e?.code, errno: e?.errno, syscall: e?.syscall, message: scrub(e?.message ?? e) });
const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function packageOf(entry) {
  for (let dir = path.dirname(entry); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const file = path.join(dir, "package.json");
    if (fs.existsSync(file)) return { dir, version: JSON.parse(fs.readFileSync(file, "utf8")).version };
  }
  return { dir: entry, version: undefined };
}

// One process's event log: buffered, appended to the arm's file in whole lines, and flushed on a crash.
function openLog(cfg) {
  const fd = fs.openSync(cfg.jsonl, "a");
  let lines = [];
  const log = (ev, fields = {}) => { lines.push(JSON.stringify({ t: now().toString(), mode: cfg.mode, client: cfg.client, ev, ...fields })); };
  const flush = () => { if (lines.length) fs.writeSync(fd, lines.join("\n") + "\n"); lines = []; };
  const crash = (kind) => (e) => {
    log("worker-error", { kind, ...errFields(e), stack: scrub(e?.stack ?? "") });
    flush();
    process.exit(3);
  };
  process.on("uncaughtException", crash("uncaughtException"));
  process.on("unhandledRejection", crash("unhandledRejection"));
  return { log, flush };
}

async function worker(cfg) {
  const { log, flush } = openLog(cfg);
  let active; // the request in flight: requests run one at a time, so a CONNECT or a target request belongs to it
  const pcAt = new Map(); // request index -> the reset to inject
  const tlsOptions = { key: fs.readFileSync(cfg.key), cert: fs.readFileSync(cfg.cert) };

  // A socket's tags are one object, so the CONNECT handler can add the tunnel to a raw socket already watched.
  const tagsOf = new WeakMap();
  const watch = (socket, tags) => {
    tagsOf.set(socket, tags);
    const emit = (ev, extra) => {
      const { tunnel, ...rest } = tags;
      log(ev, { ...rest, ...(tunnel ? { tunnel: tunnel.id, cToU: tunnel.cToU, uToC: tunnel.uToC } : {}), ...extra });
      if (tunnel && rest.side === "proxy") tunnel.note(rest.leg, ev, rest.layer);
    };
    socket.on("end", () => emit("end"));
    socket.on("error", (e) => emit("error", errFields(e)));
    socket.on("close", (hadError) => emit("close", { hadError }));
  };
  // Observing clientError replaces Node's default handling, so do what the default does.
  const clientError = (side) => (e, socket) => {
    log("clientError", { side, rport: socket?.remotePort, req: active?.req, ...errFields(e) });
    const status = { HPE_HEADER_OVERFLOW: "431 Request Header Fields Too Large", HPE_CHUNK_EXTENSIONS_OVERFLOW: "413 Payload Too Large",
      ERR_HTTP_REQUEST_TIMEOUT: "408 Request Timeout" }[e?.code] ?? "400 Bad Request";
    if (socket.writable && (!socket._httpMessage || !socket._httpMessage._headerSent)) socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy(e);
  };

  let tunnelSeq = 0;
  const byUpstreamPort = new Map();
  const newTunnel = (req, clientPort) => ({ id: ++tunnelSeq, req, clientPort, cToU: 0, uToC: 0, first: undefined, closed: new Set(),
    note(leg, ev, layer) {
      if (!this.first && (ev === "error" || ev === "end")) this.first = { leg, ev, layer };
      if (ev !== "close" || this.closed.has(leg)) return;
      this.closed.add(leg);
      if (this.closed.size === 2) log("tunnel-done", { side: "proxy", tunnel: this.id, req: this.req, firstErrorOrEnd: this.first, cToU: this.cToU, uToC: this.uToC });
    } });

  // The target: answers /healthz, /read and /write with small JSON.
  const targetRaw = new Map();
  let received = 0; // a split run's server can't see the client's requests, so it counts the ones it receives
  const target = https.createServer(tlsOptions, (req, res) => {
    const rport = req.socket.remotePort, r = active?.req, n = received++;
    log("request", { side: "target", rport, req: r, ...(cfg.split ? { n } : {}), method: req.method, url: req.url });
    res.on("finish", () => log("res-finish", { side: "target", rport, req: r }));
    res.on("close", () => log("res-close", { side: "target", rport, req: r, finished: res.writableFinished }));
    const kind = pcAt.get(cfg.split ? n : r);
    if (kind) {
      pcAt.delete(cfg.split ? n : r);
      inject(kind, rport, cfg.split ? n : r);
      if (kind === "target") return;
    }
    req.on("data", () => {});
    req.on("end", () => {
      const body = JSON.stringify(req.url === "/healthz" ? { selfHostId: "probe-instance" } : { ok: true });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
    });
  });
  target.on("connection", (raw) => {
    const rport = raw.remotePort;
    targetRaw.set(rport, raw);
    log("connection", { side: "target", layer: "tcp", rport, req: active?.req });
    watch(raw, { side: "target", layer: "tcp", rport });
  });
  target.on("secureConnection", (socket) => {
    log("secureConnection", { side: "target", layer: "tls", rport: socket.remotePort, req: active?.req, protocol: socket.getProtocol() });
    watch(socket, { side: "target", layer: "tls", rport: socket.remotePort });
  });
  target.on("tlsClientError", (e, socket) => log("tlsClientError", { side: "target", rport: socket?.remotePort, req: active?.req, ...errFields(e) }));
  target.on("clientError", clientError("target"));
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  const targetPort = target.address().port;
  const targetUrl = `https://127.0.0.1:${targetPort}`;
  const targetAuthority = `127.0.0.1:${targetPort}`;

  // The proxy: a minimal CONNECT relay, node:http for target mode and node:https for both mode.
  const proxyRaw = new Map();
  const onProxyRequest = (_req, res) => { res.writeHead(405).end(); };
  const proxy = cfg.mode === "both" ? https.createServer(tlsOptions, onProxyRequest) : http.createServer(onProxyRequest);
  proxy.on("connection", (raw) => {
    const rport = raw.remotePort;
    proxyRaw.set(rport, raw);
    log("connection", { side: "proxy", leg: "client", layer: "tcp", rport, req: active?.req });
    watch(raw, { side: "proxy", leg: "client", layer: "tcp", rport });
  });
  proxy.on("secureConnection", (socket) => log("secureConnection", { side: "proxy", leg: "client", layer: "tls", rport: socket.remotePort, req: active?.req }));
  proxy.on("tlsClientError", (e, socket) => log("tlsClientError", { side: "proxy", leg: "client", rport: socket?.remotePort, req: active?.req, ...errFields(e) }));
  proxy.on("clientError", clientError("proxy"));
  proxy.on("connect", (req, client, head) => {
    const rport = client.remotePort;
    const tunnel = newTunnel(active?.req, rport);
    active?.tunnels.push(tunnel.id);
    log("connect", { side: "proxy", leg: "client", tunnel: tunnel.id, req: tunnel.req, rport, dest: req.url, head: head.length });
    const raw = proxyRaw.get(rport);
    const rawTags = raw && tagsOf.get(raw);
    if (rawTags) rawTags.tunnel = tunnel;
    if (client !== raw) watch(client, { side: "proxy", leg: "client", layer: "tls", rport, tunnel });
    tunnel.clientRaw = raw;
    if (req.url !== targetAuthority) {
      client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = net.connect(targetPort, "127.0.0.1");
    tunnel.upstream = upstream;
    watch(upstream, { side: "proxy", leg: "upstream", layer: "tcp", tunnel });
    let upstreamEnded = false;
    upstream.once("end", () => { upstreamEnded = true; });
    upstream.once("connect", () => {
      tunnel.lport = upstream.localPort;
      byUpstreamPort.set(upstream.localPort, tunnel);
      log("upstream-connect", { side: "proxy", leg: "upstream", tunnel: tunnel.id, req: tunnel.req, lport: upstream.localPort });
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.on("data", (chunk) => { tunnel.cToU += chunk.length; });
      upstream.on("data", (chunk) => { tunnel.uToC += chunk.length; });
      client.pipe(upstream);
      upstream.pipe(client);
    });
    const relay = (leg, why, socket) => {
      if (socket.destroyed) return;
      log("relay-destroy", { side: "proxy", leg, tunnel: tunnel.id, req: tunnel.req, why });
      socket.destroy();
    };
    upstream.on("error", () => relay("client", "upstream error", client));
    // After a clean end the pipe has already ended the client leg; keep reading it (the closed pipe paused it) so its
    // own end and close arrive instead of leaving it half-open.
    upstream.on("close", () => { if (upstreamEnded) client.resume(); else relay("client", "upstream closed without end", client); });
    client.on("error", () => relay("upstream", "client error", upstream));
    client.on("close", () => relay("upstream", "client closed", upstream));
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyUrl = `${cfg.mode === "both" ? "https" : "http"}://127.0.0.1:${proxy.address().port}`;

  function inject(kind, rport, req) {
    const tunnel = byUpstreamPort.get(rport);
    const socket = kind === "target" ? targetRaw.get(rport) : kind === "proxy-client" ? tunnel?.clientRaw : tunnel?.upstream;
    log("pc-inject", { side: kind === "target" ? "target" : "proxy", kind, req, rport, tunnel: tunnel?.id, found: !!socket });
    socket?.resetAndDestroy();
  }

  const info = { node: process.version, targetPort, proxyUrl, iterations: cfg.iterations, pc: cfg.pc, extraCa: !!process.env.NODE_EXTRA_CA_CERTS,
    wall: new Date().toISOString(), split: !!cfg.split, spacingMs: cfg.spacingMs ?? 0 };
  const send = cfg.split ? undefined : await makeClient(cfg, { targetUrl, proxyUrl, targetAuthority }, info);
  // A split run's client: a process of its own per iteration, given the environment the test's child inherits.
  const runClient = async (iter) => {
    const base = cfg.client.replace(/-split$/, "");
    const env = { ...process.env, PROXY_RESET_PROBE_CLIENT: JSON.stringify({ mode: cfg.mode, client: cfg.client, base, cliDir: cfg.cliDir,
      jsonl: cfg.jsonl, pc: cfg.pc, iter, targetUrl, proxyUrl, targetAuthority }) };
    delete env.PROXY_RESET_PROBE_WORKER;
    if (base === "C1") Object.assign(env, { SANDBOX_RUNTIME: "1", http_proxy: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl,
      HTTPS_PROXY: proxyUrl, NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" });
    log("client-spawn", { iter });
    const child = spawn(process.execPath, [SELF], { env, stdio: ["ignore", "inherit", "inherit"] });
    const [code, signal] = await once(child, "exit");
    log("client-exit", { iter, code, signal });
  };
  if (cfg.split) for (let iter = 0; iter < cfg.iterations; iter++) {
    const pc = pcOf(cfg.pc, iter);
    if (pc) pcAt.set(iter * SEQUENCE.length + pc.seq, pc.kind);
  }

  log("worker-start", info);
  flush();
  let req = 0;
  for (let iter = 0; iter < cfg.iterations; iter++) {
    const pc = pcOf(cfg.pc, iter);
    if (cfg.split) await runClient(iter);
    else for (const [seq, spec] of SEQUENCE.entries()) {
      const r = req++;
      if (pc?.seq === seq) pcAt.set(r, pc.kind);
      active = { req: r, tunnels: [] };
      log("req-start", { side: "client", req: r, iter, seq, inst: spec.inst, method: spec.method, url: spec.url, timeoutMs: spec.timeoutMs,
        ...(pcAt.has(r) ? { pc: pc.kind } : {}) });
      const started = now();
      const outcome = await send(spec);
      log("req-end", { side: "client", req: r, iter, seq, tunnels: active.tunnels, ms: Number(now() - started) / 1e6, ...outcome });
      active = undefined;
      pcAt.delete(r);
    }
    flush();
    if (cfg.spacingMs && iter + 1 < cfg.iterations) await new Promise((resolve) => setTimeout(resolve, cfg.spacingMs));
  }
  await new Promise((resolve) => setTimeout(resolve, 200)); // let the last tunnel's teardown land in the log
  log("worker-end", { requests: req, wall: new Date().toISOString() });
  flush();
  process.exit(0);
}

// The clients. Each returns send(spec) for one request of the sequence; a split run calls it from the client's process.
async function makeClient(cfg, { targetUrl, proxyUrl, targetAuthority }, info) {
  const cliRequire = createRequire(path.join(cfg.cliDir, "package.json"));
  let send;
  if (cfg.client === "C1") {
    // As the test's configure(): the sandbox flag, all four proxy variables and the loopback NO_PROXY.
    Object.assign(process.env, { SANDBOX_RUNTIME: "1", http_proxy: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, HTTPS_PROXY: proxyUrl,
      NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" });
    const dist = path.join(cfg.cliDir, "dist");
    info.cliDist = { dir: path.relative(REPO, dist), clientJs: sha256(path.join(dist, "client.js")), daemonTransportJs: sha256(path.join(dist, "daemon-transport.js")),
      longRequestFetchJs: sha256(path.join(dist, "long-request-fetch.js")) };
    const lib = packageOf(cliRequire.resolve("https-proxy-agent"));
    info.httpsProxyAgent = { dir: path.relative(REPO, lib.dir), version: lib.version };
    const { DaemonClient } = await import(pathToFileURL(path.join(dist, "client.js")).href);
    let client, inst = -1;
    send = async (spec) => {
      if (spec.inst !== inst) {
        inst = spec.inst;
        client = new DaemonClient(targetUrl, { timeoutMs: spec.timeoutMs, sessionName: "builder@fixture" });
      }
      const headers = { Authorization: AUTH };
      try {
        const res = spec.method === "POST" ? await client.post(spec.url, { action: "once" }, { headers }) : await client.get(spec.url, { headers });
        return { ok: res.status === 200, status: res.status };
      } catch (e) {
        return { ok: false, ...errFields(e), causeCode: e?.causeCode, writeOutcome: e?.writeOutcome };
      }
    };
  } else if (cfg.client === "C2a" || cfg.client === "C2b") {
    const keepAlive = cfg.client === "C2a";
    const entry = cliRequire.resolve("https-proxy-agent");
    const lib = packageOf(entry);
    info.httpsProxyAgent = { dir: path.relative(REPO, lib.dir), version: lib.version, keepAlive };
    const { HttpsProxyAgent } = cliRequire("https-proxy-agent");
    // The product's shape without its wrapper: one agent per request, its signal on the agent and the request, and
    // the agent destroyed when the request closes.
    send = (spec) => new Promise((resolve) => {
      let settled = false;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), spec.timeoutMs);
      const done = (outcome) => { if (settled) return; settled = true; clearTimeout(timer); resolve(outcome); };
      const agent = new HttpsProxyAgent(new URL(proxyUrl), { keepAlive, signal: controller.signal });
      const body = spec.method === "POST" ? JSON.stringify({ action: "once" }) : undefined;
      const headers = { Authorization: AUTH, ...(body ? { "Content-Type": "application/json" } : {}) };
      const request = https.request(new URL(spec.url, targetUrl), { method: spec.method, headers, signal: controller.signal, agent }, (res) => {
        res.on("data", () => {});
        res.on("end", () => done({ ok: res.statusCode === 200, status: res.statusCode }));
        res.on("error", (e) => done({ ok: false, phase: "body", ...errFields(e) }));
        res.on("close", () => done({ ok: false, phase: "body", code: "BODY_CLOSED_EARLY" }));
      });
      request.on("error", (e) => done({ ok: false, ...errFields(e) }));
      request.once("close", () => agent.destroy());
      request.end(body);
    });
  } else if (cfg.client === "C3") {
    const transport = cfg.mode === "both" ? https : http;
    const proxyPort = Number(new URL(proxyUrl).port);
    send = (spec) => new Promise((resolve) => {
      let settled = false, phase = "connect", tunnelSocket, secure;
      const done = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        secure?.destroy();
        tunnelSocket?.destroy();
        resolve({ phase, ...outcome });
      };
      const connect = transport.request({ host: "127.0.0.1", port: proxyPort, method: "CONNECT", path: targetAuthority,
        headers: { Host: targetAuthority }, agent: false });
      const timer = setTimeout(() => { connect.destroy(); done({ ok: false, code: "PROBE_TIMEOUT" }); }, spec.timeoutMs);
      connect.on("error", (e) => done({ ok: false, ...errFields(e) }));
      connect.on("connect", (res, socket, head) => {
        tunnelSocket = socket;
        if (res.statusCode !== 200) return done({ ok: false, code: `CONNECT_${res.statusCode}` });
        if (head.length) socket.unshift(head);
        phase = "tls";
        secure = tls.connect({ socket, host: "127.0.0.1" });
        const body = spec.method === "POST" ? JSON.stringify({ action: "once" }) : "";
        const request = [`${spec.method} ${spec.url} HTTP/1.1`, `Host: ${targetAuthority}`, `Authorization: ${AUTH}`, "Connection: keep-alive",
          ...(body ? ["Content-Type: application/json", `Content-Length: ${Buffer.byteLength(body)}`] : []), "", ""].join("\r\n") + body;
        let got = Buffer.alloc(0);
        secure.once("secureConnect", () => { phase = "http"; secure.write(request); });
        secure.on("data", (chunk) => {
          got = Buffer.concat([got, chunk]);
          const end = got.indexOf("\r\n\r\n");
          if (end < 0) return;
          const headText = got.subarray(0, end).toString("latin1");
          const status = Number(headText.split(" ")[1]);
          const length = Number(/\r\ncontent-length:\s*(\d+)/i.exec(headText)?.[1]);
          if (got.length - end - 4 >= length) done({ ok: status === 200, status });
        });
        secure.on("error", (e) => done({ ok: false, ...errFields(e) }));
        secure.on("end", () => done({ ok: false, code: "EOF_BEFORE_RESPONSE" }));
        secure.on("close", () => done({ ok: false, code: "CLOSED_BEFORE_RESPONSE" }));
      });
      connect.end();
    });
  } else {
    throw new Error(`Unknown client ${cfg.client}`);
  }
  return send;
}

// A split run's client process: one iteration of the sequence against the worker's target and proxy.
async function clientChild(cfg) {
  const { log, flush } = openLog(cfg);
  const info = { node: process.version, iter: cfg.iter, extraCa: !!process.env.NODE_EXTRA_CA_CERTS, wall: new Date().toISOString() };
  const send = await makeClient({ ...cfg, client: cfg.base }, cfg, info);
  log("client-start", info);
  const pc = pcOf(cfg.pc, cfg.iter);
  for (const [seq, spec] of SEQUENCE.entries()) {
    const r = cfg.iter * SEQUENCE.length + seq;
    log("req-start", { side: "client", req: r, iter: cfg.iter, seq, inst: spec.inst, method: spec.method, url: spec.url, timeoutMs: spec.timeoutMs,
      ...(pc?.seq === seq ? { pc: pc.kind } : {}) });
    const started = now();
    const outcome = await send(spec);
    log("req-end", { side: "client", req: r, iter: cfg.iter, seq, ms: Number(now() - started) / 1e6, ...outcome });
  }
  flush();
  process.exit(0);
}

// Which endpoint closed or reset first, from the events alone (the injection markers are never read here):
// between the request's start and the client's error, the earliest error, end or close on the request's tunnel or at
// the target (target events count only before its response finished). Target first: (a). Proxy upstream leg: (b).
// Proxy client leg, or a TLS or client error at the proxy: (c). Nothing: (d).
function classify(evs, start, end, tunnels) {
  const ts = tunnels.filter((t) => t.req === end.req);
  const ids = new Set(ts.map((t) => t.tunnel));
  const ports = new Set(ts.map((t) => t.lport).filter((p) => p !== undefined));
  const inWindow = (e) => e.t >= start.t && e.t < end.t;
  const finish = evs.find((e) => e.ev === "res-finish" && ports.has(e.rport) && inWindow(e));
  const first = evs.find((e) => inWindow(e) && (
    (e.side === "proxy" && ids.has(e.tunnel) && LEG_EVENTS.includes(e.ev)) ||
    (e.side === "proxy" && (e.ev === "tlsClientError" || e.ev === "clientError")) ||
    (e.side === "target" && ports.has(e.rport) && [...LEG_EVENTS, "tlsClientError", "clientError"].includes(e.ev) && (!finish || e.t < finish.t))));
  const cls = !first ? "d" : first.side === "target" ? "a" : first.leg === "upstream" ? "b" : "c";
  const done = evs.filter((e) => e.ev === "tunnel-done" && ids.has(e.tunnel)).map((e) => ({ tunnel: e.tunnel, firstErrorOrEnd: e.firstErrorOrEnd }));
  return {
    class: cls, reading: CLASS[cls], tunnels: [...ids],
    first: first && { side: first.side, leg: first.leg, layer: first.layer, ev: first.ev, code: first.code, hadError: first.hadError,
      usBeforeClientError: Number(end.t - first.t) / 1e3 },
    targetGotRequest: evs.some((e) => e.ev === "request" && ports.has(e.rport) && inWindow(e)), targetFinished: !!finish, tunnelFirstLeg: done,
  };
}

function analyze(events, plan, workers) {
  const byWorker = new Map();
  for (const e of events) {
    e.t = BigInt(e.t);
    const key = `${e.mode}/${e.client}`;
    if (!byWorker.has(key)) byWorker.set(key, []);
    byWorker.get(key).push(e);
  }
  const summary = { arm: plan.arm, requests: 0, ok: 0, failures: 0, failuresByCode: {}, workers: [], failed: [], controls: [] };
  for (const w of workers) {
    const key = `${w.mode}/${w.client}`;
    // In time order: a split run's two processes append their lines separately.
    const evs = (byWorker.get(key) ?? []).sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
    const starts = new Map(evs.filter((e) => e.ev === "req-start").map((e) => [e.req, e]));
    const ends = evs.filter((e) => e.ev === "req-end");
    // A split run's server can't name the request; the tunnel belongs to the request whose window holds its CONNECT.
    const windowOf = (t) => ends.find((end) => starts.get(end.req)?.t <= t && t <= end.t)?.req;
    const tunnels = evs.filter((e) => e.ev === "connect" && e.side === "proxy").map((e) => ({ tunnel: e.tunnel, req: e.req ?? windowOf(e.t) }));
    for (const e of evs) if (e.ev === "upstream-connect") { const t = tunnels.find((x) => x.tunnel === e.tunnel); if (t) t.lport = e.lport; }
    const row = { mode: w.mode, client: w.client, exit: w.code, signal: w.signal, expected: plan.iterations * SEQUENCE.length, requests: ends.length, ok: 0,
      failuresByCode: {}, start: { ...evs.find((e) => e.ev === "worker-start"), ...evs.find((e) => e.ev === "client-start") },
      crash: evs.find((e) => e.ev === "worker-error") };
    const spawns = evs.filter((e) => e.ev === "client-spawn");
    if (spawns.length) {
      // The cross-process clock check: every client event between its process's spawn and exit, as the server saw them.
      const exits = evs.filter((e) => e.ev === "client-exit");
      const outOfOrder = spawns.filter((s) => {
        const x = exits.find((e) => e.iter === s.iter);
        return !x || evs.some((e) => e.side === "client" && e.iter === s.iter && (e.t <= s.t || e.t >= x.t));
      }).length;
      row.split = { children: spawns.length, failedExits: exits.filter((e) => e.code !== 0 || e.signal).length, outOfOrder };
    }
    for (const end of ends) {
      const start = starts.get(end.req);
      const where = { mode: w.mode, client: w.client, iter: end.iter, seq: end.seq, req: end.req, method: start.method, url: start.url };
      const outcome = { ok: end.ok, status: end.status, name: end.name, code: end.code, causeCode: end.causeCode, writeOutcome: end.writeOutcome,
        phase: end.phase, message: end.message, ms: end.ms };
      if (start.pc) {
        const c = classify(evs, start, end, tunnels);
        summary.controls.push({ ...where, kind: start.pc, expected: EXPECTED[start.pc], ...c, correct: !end.ok && c.class === EXPECTED[start.pc], outcome });
        continue;
      }
      summary.requests++;
      if (end.ok) { row.ok++; summary.ok++; continue; }
      const code = end.causeCode ?? end.code ?? end.name ?? `HTTP_${end.status}`;
      row.failuresByCode[code] = (row.failuresByCode[code] ?? 0) + 1;
      summary.failuresByCode[code] = (summary.failuresByCode[code] ?? 0) + 1;
      summary.failures++;
      summary.failed.push({ ...where, ...outcome, ...classify(evs, start, end, tunnels) });
    }
    summary.workers.push(row);
  }
  return summary;
}

function report(s, plan) {
  const out = [];
  out.push(`== proxy-reset-probe arm ${s.arm}: modes ${plan.modes.join(",")}, clients ${plan.clients.join(",")}, ` +
    (plan.pc ? `positive controls ${plan.pc} per kind per mode per client` : `${plan.iterations} iterations of the 6-request sequence`) +
    `${plan.spacingMs ? `, ${plan.spacingMs} ms between iterations` : ""}${plan.nodeDebug ? ", NODE_DEBUG=http,https,net,tls" : ""}; ${plan.wallStart} to ${plan.wallEnd}`);
  for (const w of s.workers) {
    const st = w.start ?? {};
    out.push(`  ${w.mode}/${w.client}: ${w.requests}/${w.expected} requests ended, ${w.ok} ok, failures ${JSON.stringify(w.failuresByCode)}; ` +
      `worker exit ${w.exit}${w.signal ? ` signal ${w.signal}` : ""}; node ${st.node}` +
      (st.httpsProxyAgent ? `; https-proxy-agent ${st.httpsProxyAgent.version} (${st.httpsProxyAgent.dir})` : "") +
      (st.cliDist ? `; ${st.cliDist.dir}/daemon-transport.js sha256 ${st.cliDist.daemonTransportJs.slice(0, 16)}` : "") +
      (w.split ? `; split: ${w.split.children} client processes, ${w.split.failedExits} failed exits, ${w.split.outOfOrder} outside their spawn-exit window` : ""));
    if (w.crash) out.push(`    WORKER ERROR ${w.crash.kind}: ${w.crash.name} ${w.crash.code ?? ""} ${w.crash.message}\n${w.crash.stack}`);
  }
  out.push(`  TOTAL (positive controls not counted): ${s.requests} requests, ${s.ok} ok, ${s.failures} failed; by code ${JSON.stringify(s.failuresByCode)}`);
  for (const f of s.failed) {
    out.push(`  FAIL ${f.mode}/${f.client} iter ${f.iter} seq ${f.seq} req ${f.req} ${f.method} ${f.url} tunnel ${f.tunnels.join(",") || "none"}: ` +
      `${f.name ?? ""} code ${f.code} causeCode ${f.causeCode} writeOutcome ${f.writeOutcome} phase ${f.phase} after ${f.ms?.toFixed(1)} ms ` +
      `"${f.message ?? ""}" -> (${f.class}) ${f.reading}; first ${JSON.stringify(f.first ?? null)}; target got request ${f.targetGotRequest}, ` +
      `finished ${f.targetFinished}; tunnel first error/end ${JSON.stringify(f.tunnelFirstLeg)}`);
  }
  if (plan.pc) {
    for (const c of s.controls) {
      out.push(`  PC ${c.correct ? "OK  " : "MISS"} ${c.mode}/${c.client} inject ${c.kind} at req ${c.req} (${c.method} ${c.url}) tunnel ${c.tunnels.join(",") || "none"}: ` +
        `classed (${c.class}) ${c.reading}, expected (${c.expected}) ${CLASS[c.expected]}; first ${JSON.stringify(c.first ?? null)}; ` +
        `client saw ${c.outcome.ok ? "a success" : `${c.outcome.name ?? ""} code ${c.outcome.code} causeCode ${c.outcome.causeCode} "${c.outcome.message ?? ""}"`}`);
    }
    const right = s.controls.filter((c) => c.correct).length;
    out.push(`  PC VERDICT: ${right}/${s.controls.length} positive controls classed to the injected endpoint`);
  }
  return out.join("\n");
}

async function driver(argv) {
  const plan = { modes: ["target", "both"], clients: ["C1", "C2a", "C2b", "C3"], iterations: 0, pc: 0, spacingMs: 0, nodeDebug: false, cliDir: path.join(REPO, "packages/cli") };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i], value = () => argv[++i];
    if (flag === "--arm") plan.arm = value();
    else if (flag === "--out") plan.out = path.resolve(value());
    else if (flag === "--modes") plan.modes = value().split(",");
    else if (flag === "--clients") plan.clients = value().split(",");
    else if (flag === "--iterations") plan.iterations = Number(value());
    else if (flag === "--pc") plan.pc = Number(value());
    else if (flag === "--spacing-ms") plan.spacingMs = Number(value());
    else if (flag === "--node-debug") plan.nodeDebug = true;
    else if (flag === "--cli-dir") plan.cliDir = path.resolve(value());
    else throw new Error(`Unknown argument ${flag}`);
  }
  if (!plan.arm || !plan.out || !(plan.iterations > 0 || plan.pc > 0)) throw new Error("Need --arm, --out and --iterations or --pc");
  for (const client of plan.clients) if (!CLIENTS.includes(client)) throw new Error(`Unknown client ${client}`);
  if (plan.pc) plan.iterations = plan.pc * PC_KINDS.length;
  fs.mkdirSync(plan.out, { recursive: true });
  const jsonl = path.join(plan.out, `${plan.arm}.jsonl`);
  fs.writeFileSync(jsonl, "");
  plan.wallStart = new Date().toISOString();
  const certs = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-reset-probe-"));
  const debugFd = plan.nodeDebug ? fs.openSync(path.join(plan.out, `${plan.arm}.node-debug.log`), "w") : undefined;
  const workers = [];
  try {
    for (const mode of plan.modes) {
      // One self-signed certificate per mode, made as the test fixture makes it.
      const dir = fs.mkdtempSync(path.join(certs, `${mode}-`));
      const cert = path.join(dir, "certificate.pem"), key = path.join(dir, "key.pem");
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key,
        "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
      for (const client of plan.clients) {
        const cfg = { mode, client, iterations: plan.iterations, pc: plan.pc, key, cert, cliDir: plan.cliDir, jsonl,
          split: client.endsWith("-split"), spacingMs: plan.spacingMs };
        const env = { ...process.env, NODE_EXTRA_CA_CERTS: cert, PROXY_RESET_PROBE_WORKER: JSON.stringify(cfg) };
        if (plan.nodeDebug) env.NODE_DEBUG = "http,https,net,tls";
        const child = spawn(process.execPath, [SELF], { env, stdio: ["ignore", "inherit", debugFd ?? "inherit"] });
        const [code, signal] = await once(child, "exit");
        workers.push({ mode, client, code, signal });
      }
    }
  } finally {
    fs.rmSync(certs, { recursive: true, force: true });
    if (debugFd !== undefined) fs.closeSync(debugFd);
  }
  plan.wallEnd = new Date().toISOString();
  const events = fs.readFileSync(jsonl, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const summary = analyze(events, plan, workers);
  fs.writeFileSync(path.join(plan.out, `${plan.arm}.summary.json`), JSON.stringify({ plan: { ...plan, cliDir: path.relative(REPO, plan.cliDir), out: undefined }, ...summary },
    (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  console.log(report(summary, plan));
  const broken = summary.workers.some((w) => w.exit !== 0 || w.signal || w.requests !== w.expected || w.split?.failedExits || w.split?.outOfOrder);
  const missed = plan.pc ? summary.controls.some((c) => !c.correct) || summary.failures > 0 : summary.failures > 0;
  process.exitCode = broken ? 2 : missed ? 1 : 0;
}

if (process.env.PROXY_RESET_PROBE_CLIENT) await clientChild(JSON.parse(process.env.PROXY_RESET_PROBE_CLIENT));
else if (process.env.PROXY_RESET_PROBE_WORKER) await worker(JSON.parse(process.env.PROXY_RESET_PROBE_WORKER));
else await driver(process.argv.slice(2));
