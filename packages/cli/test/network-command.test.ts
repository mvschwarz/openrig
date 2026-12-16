// `rig network connect | status | disconnect` against the daemon's real network routes.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Command } from "commander";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NetworkBindingStore } from "../../daemon/src/domain/network/network-bindings.js";
import { networkCommand, shownHubUrl, type NetworkDeps } from "../src/commands/network.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { RigRepository } from "../../daemon/src/domain/rig-repository.js";
import { networkRoutes } from "../../daemon/src/routes/network.js";

let db: Database.Database;
let home: string;
let app: Hono;
let rigs: RigRepository;
/** Each write the CLI sent, with how long it would wait for the daemon. */
const posts: Array<{ url: string; timeoutMs?: number }> = [];
/** An account that answers the connector routes: a key for the one-time code, a bearer for each newly listed name. */
const listed = new Set<string>();
const accountFetch = async (url: string, init: { method: string; body: string }) => {
  const path = new URL(url).pathname;
  const body = JSON.parse(init.body) as { code?: string; participants?: string[] };
  const reply = (status: number, json: unknown) => ({ status, json: async () => json });
  if (path === "/api/connector/enroll") return body.code === "ec1.page" ? reply(200, { installation: { id: "inst-1", name: "lab" }, key: "oik1_c_inst-1_key" }) : reply(400, { error: "code_not_current" });
  const participants = (body.participants ?? []).map((name) => (listed.has(name) ? { name, state: "connected" } : (listed.add(name), { name, state: "connected", bearer: `bear-${name}` })));
  return reply(200, { participants, mcp: "https://account.example/mcp", rig: "acct" });
};
const routesWith = (bearerToken: string | null, fetchFromAccount: typeof accountFetch = accountFetch) => {
  const next = new Hono();
  next.use("*", async (c, n) => { c.set("rigRepo" as never, rigs as never); await n(); });
  next.route("/api/network", networkRoutes({ home, bearerToken, accountFetch: fetchFromAccount as never, selfHostId: () => "host-a" }));
  return next;
};
beforeEach(() => {
  db = new Database(":memory:");
  migrate(db, ALL_MIGRATIONS);
  rigs = new RigRepository(db);
  const node = rigs.addNode(rigs.createRig("lab").id, "impl", { runtime: "claude-code" });
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s1', ?, 'dev-impl@lab', 'running')").run(node.id);
  home = mkdtempSync(join(tmpdir(), "openrig-network-cli-"));
  app = routesWith(null);
  posts.length = 0;
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

function cli(tokenFile: Record<string, string> = {}, extra: Partial<NetworkDeps> = {}) {
  const lifecycleDeps: LifecycleDeps = {
    spawn: vi.fn(), fetch: vi.fn(async () => ({ ok: true })), kill: vi.fn(),
    readFile: (p) => p === STATE_FILE ? JSON.stringify({ pid: 123, port: 19731, db: "/fixture/test.sqlite", startedAt: new Date().toISOString() }) : null,
    writeFile: vi.fn(), removeFile: vi.fn(), exists: (p) => p === STATE_FILE, mkdirp: vi.fn(), openForAppend: () => 3, isProcessAlive: () => true,
  } as LifecycleDeps;
  const call = async (method: "GET" | "POST", url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(url, { method, headers: { "Content-Type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, data: await res.json() };
  };
  const deps: NetworkDeps = {
    lifecycleDeps,
    clientFactory: () => ({ get: (url: string) => call("GET", url), post: (url: string, body: unknown, options?: { headers?: Record<string, string>; timeoutMs?: number }) => {
      posts.push({ url, timeoutMs: options?.timeoutMs });
      return call("POST", url, body, options?.headers);
    } }) as never,
    readTokenFile: (path) => { if (!(path in tokenFile)) throw new Error("no such file"); return tokenFile[path]!; },
    ...extra,
  };
  return new Command().exitOverride().addCommand(networkCommand(deps));
}

const CODE = "ec1.page";
const SITE = ["--site", "https://account.example"];
/** Everything the CLI printed, to check the code never shows up in it. */
const printed = (...spies: Array<{ mock: { calls: unknown[][] } }>) => spies.flatMap((spy) => spy.mock.calls.flat()).map(String).join("\n");

it.each([
  ["--code-file", (readStdin: () => Promise<string>) => ({ readCodeFile: (path: string) => { if (path !== "/code") throw new Error("no such file"); return CODE; }, readStdin }), ["--code-file", "/code"]],
  ["--code-stdin", (readStdin: () => Promise<string>) => ({ readStdin }), ["--code-stdin"]],
] as const)("enrolls with the one-time code from %s, as with the argument, without the code on the command line or in output", async (flag, deps, args) => {
  listed.clear();
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const readStdin = vi.fn(async () => `${CODE}\n`);
  const argv = ["node", "rig", "network", "enroll", ...args, ...SITE];
  await cli({}, deps(readStdin)).parseAsync(argv);
  expect(process.exitCode).toBeUndefined();
  // The account stub enrolls only for this exact code, so enrolling proves the read code reached the enrollment body.
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Enrolled at https:\/\/account\.example\/ as installation lab \(neti-[0-9a-f]{20}\)\nFleet inventory: not shared unless you choose to[^\n]*\nConnect a seat with rig network connect/);
  expect(posts.map((p) => p.url)).toEqual(["/api/network/installations"]);
  expect(readStdin).toHaveBeenCalledTimes(flag === "--code-stdin" ? 1 : 0);
  expect(argv.join(" ")).not.toContain(CODE);
  expect(printed(out, err)).not.toContain(CODE);
});

it("reads --code-file from disk with the default reader, trimmed, and notes a file others can read without showing it", async () => {
  listed.clear();
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const file = join(home, "code.txt");
  writeFileSync(file, `${CODE}\n`);
  chmodSync(file, 0o644); // whatever the umask, so the note is exercised
  await cli().parseAsync(["node", "rig", "network", "enroll", "--code-file", file, ...SITE]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Enrolled at https:\/\/account\.example\//);
  expect(String(err.mock.calls[0]?.[0])).toBe(`Note: ${file} can be read by other users of this machine.`);
  expect(printed(out, err)).not.toContain(CODE);
});

it("refuses a missing, doubled or unreadable code before contacting the daemon, and never falls back to another source", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const readStdin = vi.fn(async () => `${CODE}\n`);
  const readCodeFile = (path: string) => { if (path === "/empty") return ""; throw new Error("no such file"); };
  const run = async (args: string[], extra: Partial<NetworkDeps> = { readCodeFile, readStdin }) => {
    process.exitCode = undefined;
    await cli({}, extra).parseAsync(["node", "rig", "network", "enroll", ...args, ...SITE]);
    return { exitCode: process.exitCode, message: String(err.mock.calls.at(-1)?.[0]) };
  };
  expect(await run([])).toEqual({ exitCode: 1, message: "Give the one-time code: as the argument, with --code-file <path>, or with --code-stdin." });
  for (const doubled of [[CODE, "--code-file", "/code"], [CODE, "--code-stdin"], ["--code-file", "/code", "--code-stdin"]]) {
    expect(await run(doubled)).toEqual({ exitCode: 1, message: "Give the one-time code once: as the argument, with --code-file <path>, or with --code-stdin." });
  }
  expect(await run(["--code-file", "/missing"])).toEqual({ exitCode: 1, message: "Can't read the code file: no such file" });
  expect(await run(["--code-file", "/empty"])).toEqual({ exitCode: 1, message: "The code file /empty is empty." });
  expect(await run(["--code-stdin"], { readStdin: async () => " \n" })).toEqual({ exitCode: 1, message: "Standard input held no code." });
  expect(await run(["--code-stdin"], { readStdin: async () => { throw new Error("stdin closed"); } })).toEqual({ exitCode: 1, message: "Can't read the code from standard input: stdin closed" });
  // Standard input is read only when asked for, and a failed read never falls back to another source.
  expect(readStdin).not.toHaveBeenCalled();
  expect(posts).toEqual([]);
  expect(printed(err)).not.toContain(CODE);
});

it("connects a seat with its token file, shows it in status without the token, and disconnects it", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli({ "/tok": "tok-abc" }).parseAsync(["node", "rig", "network", "connect", "dev-impl@lab", "--hub", "https://hub.example/mcp", "--as", "alex@team", "--token-file", "/tok"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Connected netb-[0-9a-f]{20}  dev-impl@lab -> alex@team at https:\/\/hub\.example\/mcp  no contact yet/);

  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  const status = String(out.mock.calls.at(-1)?.[0]);
  expect(JSON.parse(status).bindings).toEqual([expect.objectContaining({ localSession: "dev-impl@lab", hubSeat: "alex@team", state: "active" })]);
  expect(status).not.toContain("tok-abc");

  await cli().parseAsync(["node", "rig", "network", "disconnect", "dev-impl@lab", "--reason", "done"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Disconnected netb-[0-9a-f]{20}  dev-impl@lab -> alex@team .*disconnected \(done\)\nRemove the participant on the hub too/);
  expect(process.exitCode).toBeUndefined();
});

it("names the daemon's refusal and exits 1, and an unreadable token file sends nothing", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli({ "/tok": "tok-abc" }).parseAsync(["node", "rig", "network", "connect", "nobody@lab", "--hub", "https://hub.example/mcp", "--as", "alex@team", "--token-file", "/tok"]);
  expect(String(err.mock.calls.at(-1)?.[0])).toBe("No local seat is named 'nobody@lab'. (seat_not_found)");
  expect(process.exitCode).toBe(1);
  process.exitCode = undefined;
  await cli().parseAsync(["node", "rig", "network", "connect", "dev-impl@lab", "--hub", "https://hub.example/mcp", "--as", "alex@team", "--token-file", "/missing"]);
  expect(String(err.mock.calls.at(-1)?.[0])).toBe("Can't read the token file: no such file");
  expect(process.exitCode).toBe(1);
  expect((await app.request("/api/network/bindings").then((r) => r.json()) as { bindings: unknown[] }).bindings).toHaveLength(0);
});

it("a plain-http hub needs --allow-http: refused with the remedy, then connected and shown unencrypted in status and JSON", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const args = ["node", "rig", "network", "connect", "dev-impl@lab", "--hub", "http://192.0.2.7:7433/mcp", "--as", "alex@team", "--token-file", "/tok"];
  await cli({ "/tok": "tok-abc" }).parseAsync(args);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toMatch(/plain http, .*unencrypted.*--allow-http to accept that for this binding\. \(http_not_allowed\)$/);
  process.exitCode = undefined;

  await cli({ "/tok": "tok-abc" }).parseAsync([...args, "--allow-http"]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Connected netb-[0-9a-f]{20}  dev-impl@lab -> alex@team at http:\/\/192\.0\.2\.7:7433\/mcp  UNENCRYPTED \(http, allowed for this binding\)/);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toContain("UNENCRYPTED (http, allowed for this binding)");
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  const json = String(out.mock.calls.at(-1)?.[0]);
  expect(JSON.parse(json).bindings).toEqual([expect.objectContaining({ hubUrl: "http://192.0.2.7:7433/mcp", allowHttp: true, unencrypted: true })]);
  expect(json).not.toContain("tok-abc");
});

it("status shows a hub item closed elsewhere under its binding, in text and JSON", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli({ "/tok": "tok-abc" }).parseAsync(["node", "rig", "network", "connect", "dev-impl@lab", "--hub", "https://hub.example/mcp", "--as", "alex@team", "--token-file", "/tok"]);
  const bindingId = String(out.mock.calls.at(-1)?.[0]).match(/netb-[0-9a-f]{20}/)![0];
  db.prepare(`INSERT INTO network_receipts (local_qitem_id, binding_id, hub_qitem_id, created_at, settled_at, outcome, last_error)
    VALUES ('qitem-net-0001', ?, 'hub-9', '2026-11-11T19:00:00Z', '2026-11-11T19:01:00Z', 'closed_on_hub', 'closed elsewhere (done, canceled)')`).run(bindingId);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toContain("\n  hub item hub-9 was closed elsewhere before its result arrived; the result stays on qitem-net-0001");
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).bindings[0].closedElsewhere).toEqual([{ hubItem: "hub-9", localItem: "qitem-net-0001", note: "closed elsewhere (done, canceled)" }]);
});

it("enrolls with the account page's code, connects a seat by name through it, and shows both in status", async () => {
  listed.clear();
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", "ec1.page", "--site", "https://account.example"]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Enrolled at https:\/\/account\.example\/ as installation lab \(neti-[0-9a-f]{20}\)\nFleet inventory: not shared unless you choose to[^\n]*\nConnect a seat with rig network connect <seat> --as <name>\.$/);

  await cli().parseAsync(["node", "rig", "network", "connect", "dev-impl@lab", "--hub", "https://hub.example/mcp", "--as", "alex@team"]);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toBe("Give both --hub and --token-file, or neither to connect through the enrolled account.");
  process.exitCode = undefined;

  await cli().parseAsync(["node", "rig", "network", "connect", "dev-impl@lab", "--as", "alpha"]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Connected netb-[0-9a-f]{20}  dev-impl@lab -> alpha@acct at https:\/\/account\.example\/mcp  no contact yet\nWork for alpha@acct reaches dev-impl@lab/);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const status = String(out.mock.calls.at(-1)?.[0]).split("\n");
  expect(status[0]).toMatch(/^Enrolled at https:\/\/account\.example\/ as installation lab \(neti-/);
  // Under the enrollment, its sharing choice as it is now (CodeRabbit on #4394), then the connection.
  expect(status[1]).toMatch(/^  Fleet inventory: not shared unless you choose to/);
  expect(status[2]).toMatch(/^netb-[0-9a-f]{20}  dev-impl@lab -> alpha@acct at https:\/\/account\.example\/mcp/);
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  expect(String(out.mock.calls.at(-1)?.[0])).not.toMatch(/oik1_|bear-alpha/);

  await cli().parseAsync(["node", "rig", "network", "disconnect", "dev-impl@lab"]);
  expect(process.exitCode).toBeUndefined();
  const disconnected = String(out.mock.calls.at(-1)?.[0]);
  expect(disconnected).toMatch(/\nThe account stopped listing alpha, which revokes it there\.$/);
  expect(disconnected).not.toContain("Remove the participant on the hub");
  // Every network write waits past the daemon's 30 s account deadline, so the account's own answer is what's shown.
  expect(posts.map((p) => p.url)).toEqual(["/api/network/installations", "/api/network/bindings", expect.stringMatching(/^\/api\/network\/bindings\/.+\/disconnect$/)]);
  for (const p of posts) expect(p.timeoutMs).toBeGreaterThanOrEqual(45_000);
});

const nameTakenFallback = "Another connection to the account already uses that name. Choose another.";
it.each([
  ["the account's advice", "Reconnect the existing agent, Replace it, or use a new agent.", "Reconnect the existing agent, Replace it, or use a new agent."],
  ["advice with terminal controls", "\u001b[31mReconnect\u001b[0m\nusing\tReplace\u0000or\u202euse a new agent.\u2028", "Reconnect using Replace or use a new agent."],
  ["ordinary advice over the display cap", "a".repeat(401), "a".repeat(400)],
  ["an emoji that ends at the display cap, kept whole", "a".repeat(398) + "😀" + "b", "a".repeat(398) + "😀"],
  ["an emoji the display cap would split, dropped whole", "a".repeat(399) + "😀", "a".repeat(399)],
  ["advice at the raw limit", "a".repeat(4096), "a".repeat(400)],
  ["advice over the raw limit", "a".repeat(4097), nameTakenFallback],
  ["oversized advice before whitespace cleaning", " ".repeat(4096) + "Reconnect.", nameTakenFallback],
  ["no message", undefined, nameTakenFallback],
  ["a null message", null, nameTakenFallback],
  ["a JSON object", { action: "Reconnect" }, nameTakenFallback],
  ["a JSON array", ["Reconnect"], nameTakenFallback],
  ["a JSON string", '{"action":"Reconnect"}', nameTakenFallback],
  ["an empty message", "", nameTakenFallback],
  ["only whitespace and controls", " \t\n\u0000\u001b[31m\u001b[0m\u202e", nameTakenFallback],
] as const)("a name_taken refusal shows %s in text and JSON", async (_case, message, expected) => {
  app = routesWith(null, async (url, init) => new URL(url).pathname === "/api/connector/identities"
    ? { status: 409, json: async () => ({ error: "name_taken", message }) }
    : accountFetch(url, init));
  vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  expect(process.exitCode).toBeUndefined();

  for (const json of [false, true]) {
    process.exitCode = undefined;
    await cli().parseAsync(["node", "rig", "network", "connect", "dev-impl@lab", "--as", "alpha", ...(json ? ["--json"] : [])]);
    const output = String(err.mock.calls.at(-1)?.[0]);
    if (json) expect(JSON.parse(output)).toEqual({ error: "name_taken", message: expected });
    else expect(output).toBe(`${expected} (name_taken)`);
    expect(process.exitCode).toBe(1);
  }
  expect((await app.request("/api/network/bindings").then((r) => r.json())).bindings).toHaveLength(0);
});

it.each([
  [400, "bad_names", "The account refused the participant names."],
  [401, "not_enrolled", "The account doesn't recognize this installation any more. Get a new code from the account page and run rig network enroll <code> --site https://account.example/ --replace."],
  [409, "other_conflict", nameTakenFallback],
] as const)("an account %s %s refusal keeps Core's existing advice", async (status, error, message) => {
  app = routesWith(null, async (url, init) => new URL(url).pathname === "/api/connector/identities"
    ? { status, json: async () => ({ error, message: "Reconnect instead." }) }
    : accountFetch(url, init));
  vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "connect", "dev-impl@lab", "--as", "alpha", "--json"]);
  expect(JSON.parse(String(err.mock.calls.at(-1)?.[0]))).toEqual({ error, message });
  expect(process.exitCode).toBe(1);
});

it("with two networks: enroll names each, connect takes --network, status names it, and unenroll says what the account confirmed", async () => {
  // An account that names the code's network and can end an installation (until it's switched off below).
  const networks: Record<string, { id: string; handle: string; label: string }> = {
    "a.1": { id: "netalpha", handle: "hhalpha", label: "Alpha" }, "b.1": { id: "netbeta", handle: "hhbeta", label: "Beta" },
  };
  const installs = new Map<string, { network: { id: string; handle: string; label: string }; names: Set<string> }>();
  let unenrollOffered = false;
  const twoNetworks = async (url: string, init: { method: string; body: string; headers?: Record<string, string> }) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body) as { code?: string; participants?: string[] };
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    if (path === "/api/connector/enroll") {
      const network = networks[body.code ?? ""];
      if (!network) return reply(400, { error: "code_not_current" });
      installs.set(`oik1_${network.id}_key`, { network, names: new Set() });
      return reply(200, { installation: { id: `inst-${network.id}`, name: "lab" }, key: `oik1_${network.id}_key`, network });
    }
    const install = installs.get(init.headers?.Authorization?.replace(/^Bearer /, "") ?? "");
    if (!install) return reply(401, { error: "not_enrolled" });
    if (path === "/api/connector/unenroll") return unenrollOffered ? reply(200, { ok: true }) : reply(404, { error: "not_found" });
    const participants = (body.participants ?? []).map((name) => (install.names.has(name) ? { name, state: "connected" } : (install.names.add(name), { name, state: "connected", bearer: `bear-${name}` })));
    return reply(200, { participants, mcp: `https://account.example/n/${install.network.handle}/mcp`, rig: `n-${install.network.id}`, network: install.network });
  };
  app = routesWith(null, twoNetworks as never);
  const node = rigs.addNode(rigs.listRigs().find((r) => r.name === "lab")!.id, "qa", { runtime: "claude-code" });
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s2', ?, 'dev-qa@lab', 'running')").run(node.id);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const last = (spy: typeof out) => String(spy.mock.calls.at(-1)?.[0]);

  await cli().parseAsync(["node", "rig", "network", "enroll", "a.1", ...SITE]);
  expect(last(out)).toMatch(/^Enrolled at https:\/\/account\.example\/ in Alpha \(hhalpha\) as installation lab \(neti-[0-9a-f]{20}\)\n/);
  await cli().parseAsync(["node", "rig", "network", "enroll", "b.1", ...SITE]);
  expect(last(out)).toMatch(/^Enrolled at https:\/\/account\.example\/ in Beta \(hhbeta\) as installation lab \(neti-/);

  await cli().parseAsync(["node", "rig", "network", "connect", "dev-impl@lab", "--as", "alpha"]);
  expect(process.exitCode).toBe(1);
  expect(last(err)).toMatch(/Name the network with --network <network>: Alpha \(hhalpha\): hhalpha; Beta \(hhbeta\): hhbeta\. \(network_selection_needed\)$/);
  process.exitCode = undefined;
  await cli().parseAsync(["node", "rig", "network", "connect", "dev-impl@lab", "--as", "alpha", "--network", "hhalpha"]);
  expect(process.exitCode).toBeUndefined();
  expect(last(out)).toMatch(/^Connected netb-[0-9a-f]{20}  dev-impl@lab -> alpha@n-netalpha at https:\/\/account\.example\/n\/hhalpha\/mcp  in Alpha \(hhalpha\)  no contact yet\n/);
  await cli().parseAsync(["node", "rig", "network", "connect", "dev-qa@lab", "--as", "beta", "--network", "Beta"]);
  expect(last(out)).toContain("-> beta@n-netbeta at https://account.example/n/hhbeta/mcp");

  await cli().parseAsync(["node", "rig", "network", "status"]);
  const status = last(out).split("\n");
  expect(status.filter((l) => l.startsWith("Enrolled at")).map((l) => l.replace(/\(neti-[0-9a-f]{20}\)/, "(neti)"))).toEqual([
    "Enrolled at https://account.example/ in Alpha (hhalpha) as installation lab (neti)",
    "Enrolled at https://account.example/ in Beta (hhbeta) as installation lab (neti)",
  ]);
  expect(status.find((l) => l.includes("dev-impl@lab"))).toContain("at https://account.example/n/hhalpha/mcp  in Alpha (hhalpha)");

  // An account that can't end an installation yet: the seat is disconnected here, and the account page is the remedy.
  await cli().parseAsync(["node", "rig", "network", "unenroll", "hhalpha"]);
  expect(process.exitCode).toBeUndefined();
  expect(last(out)).toMatch(/^Unenrolled Alpha \(hhalpha\) at https:\/\/account\.example\/ \(neti-[0-9a-f]{20}\)\.\nDisconnected 1 seat:\n  netb-[0-9a-f]{20}  dev-impl@lab as alpha\nThe account couldn't confirm it ended the installation \(this account doesn't offer ending an installation from here yet\): remove it on the account page\.$/);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const after = last(out);
  expect(after).not.toContain("in Alpha (hhalpha) as installation");
  expect(after).toContain("couldn't confirm the account dropped alpha: its network was unenrolled here, so remove it on the account page");
  expect(after).toMatch(/dev-qa@lab -> beta@n-netbeta at https:\/\/account\.example\/n\/hhbeta\/mcp  in Beta \(hhbeta\)/);

  unenrollOffered = true;
  await cli().parseAsync(["node", "rig", "network", "unenroll", "Beta"]);
  expect(last(out)).toMatch(/\nThe account ended the installation, so its names are dropped there\.$/);
  expect(posts.filter((p) => p.url.endsWith("/unenroll")).every((p) => (p.timeoutMs ?? 0) >= 45_000)).toBe(true);
});

it("--replace stays a plain flag: today's `enroll --replace <code>` keeps its code, and --network names which of several to replace", async () => {
  // Each code is a new installation in its network; ending one always succeeds.
  const networks: Record<string, { id: string; handle: string; label: string }> = {
    "a.1": { id: "netalpha", handle: "hhalpha", label: "Alpha" }, "a.2": { id: "netalpha", handle: "hhalpha", label: "Alpha" },
    "a.3": { id: "netalpha", handle: "hhalpha", label: "Alpha" }, "b.1": { id: "netbeta", handle: "hhbeta", label: "Beta" },
  };
  const ended: string[] = [];
  app = routesWith(null, (async (url: string, init: { method: string; body: string; headers?: Record<string, string> }) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body) as { code?: string; participants?: string[] };
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    if (path === "/api/connector/enroll") {
      const network = networks[body.code ?? ""];
      return network ? reply(200, { installation: { id: `inst-${body.code}`, name: "lab" }, key: `oik1_${body.code}_key`, network }) : reply(400, { error: "code_not_current" });
    }
    if (path === "/api/connector/unenroll") { ended.push(init.headers?.Authorization ?? ""); return reply(200, { ok: true }); }
    return reply(200, { participants: [], mcp: "https://account.example/mcp", rig: "" });
  }) as never);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const last = (spy: typeof out) => String(spy.mock.calls.at(-1)?.[0]);
  const installationIds = async () => ((await (await app.request("/api/network/bindings")).json()) as { installations: Array<{ installationId: string }> })
    .installations.map((i) => i.installationId);

  // One enrollment, today's argument order: the word after --replace is the code, not a network.
  await cli().parseAsync(["node", "rig", "network", "enroll", "a.1", ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "enroll", "--replace", "a.2", ...SITE]);
  expect(process.exitCode).toBeUndefined();
  expect(last(out)).toMatch(/^Enrolled at https:\/\/account\.example\/ in Alpha \(hhalpha\) as installation lab \(neti-[0-9a-f]{20}\)\nThe account ended the old installation/);
  expect(ended).toEqual(["Bearer oik1_a.1_key"]);
  expect(await installationIds()).toEqual(["inst-a.2"]);

  // Two enrollments: a bare --replace lists them, naming --network; --network picks one, in either order.
  await cli().parseAsync(["node", "rig", "network", "enroll", "b.1", ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "enroll", "--replace", "a.3", ...SITE]);
  expect(process.exitCode).toBe(1);
  expect(last(err)).toMatch(/Name the network with --replace --network <network>: Alpha \(hhalpha\): hhalpha; Beta \(hhbeta\): hhbeta\. \(network_selection_needed\)$/);
  process.exitCode = undefined;
  await cli().parseAsync(["node", "rig", "network", "enroll", "--replace", "a.3", ...SITE, "--network", "hhalpha"]);
  expect(process.exitCode).toBeUndefined();
  expect(ended).toEqual(["Bearer oik1_a.1_key", "Bearer oik1_a.2_key"]);
  expect((await installationIds()).sort()).toEqual(["inst-a.3", "inst-b.1"]);

  // --network alone is refused before anything is sent: a code enrolls in its own network.
  const sent = posts.length;
  await cli().parseAsync(["node", "rig", "network", "enroll", "a.3", ...SITE, "--network", "hhbeta"]);
  expect(process.exitCode).toBe(1);
  expect(last(err)).toBe("--network names the enrollment to replace, so it goes with --replace. A new code enrolls in the network it was made for.");
  expect(posts.length).toBe(sent);
});

it("sends the operator bearer on its writes, so a daemon with one configured takes them", async () => {
  app = routesWith("op-secret");
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const connectArgs = ["node", "rig", "network", "connect", "dev-impl@lab", "--hub", "https://hub.example/mcp", "--as", "alex@team", "--token-file", "/tok"];
  vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", "wrong");
  await cli({ "/tok": "tok-abc" }).parseAsync(connectArgs);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toContain("bearer token does not match");
  process.exitCode = undefined;
  vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", "op-secret");
  await cli({ "/tok": "tok-abc" }).parseAsync(connectArgs);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Connected netb-/);
  await cli().parseAsync(["node", "rig", "network", "disconnect", "dev-impl@lab"]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Disconnected netb-/);
});

// Only a user name or password in a hub URL is refused, so a query string can carry a pasted credential: status doesn't print it.
it("status hides a hub URL's query string and leaves a plain URL as it is", () => {
  expect(shownHubUrl("https://hub.example.test/rig?token=s3cret&x=1")).toBe("https://hub.example.test/rig (query hidden)");
  expect(shownHubUrl("https://hub.example.test/rig?token=s3cret")).not.toContain("s3cret");
  expect(shownHubUrl("https://hub.example.test/rig#token=s3cret")).toBe("https://hub.example.test/rig (fragment hidden)");
  expect(shownHubUrl("https://hub.example.test/rig?token=s3cret#x=s3cret")).toBe("https://hub.example.test/rig (query and fragment hidden)");
  expect(shownHubUrl("https://hub.example.test/rig")).toBe("https://hub.example.test/rig");
  expect(shownHubUrl("not a url")).toBe("not a url");
});


it("shows provider removal pending and superseded distinctly without credentials", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const store = new NetworkBindingStore(db, home);
  const provider = { id: "example", installation: "local", participant: "alex" };
  const b = store.create({ session: "dev-impl@lab", hubUrl: "https://hub.example/mcp", hubSeat: "alex@team", token: "private-work", provider, removal: { revision: "r1", token: "private-removal" } });
  store.disconnect(b.id);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toContain("provider removal pending");
  store.reportProviderRemoval(b.id, { provider, removalRevision: "r1", status: "superseded" });
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const text = String(out.mock.calls.at(-1)?.[0]); expect(text).toContain("superseded"); expect(text).toContain("not confirmed removed");
  expect(text).not.toMatch(/private-work|private-removal/);
});

// Status must distinguish the current local connection from earlier records without changing either.
function reconnected(state: "revoked" | "disconnected", extra: Partial<Parameters<NetworkBindingStore["create"]>[0]> = {}) {
  let now = new Date("2026-12-11T10:00:00Z");
  const store = new NetworkBindingStore(db, home, () => now);
  const input = { session: "dev-impl@lab", hubUrl: "https://hub.example/mcp", hubSeat: "alex@team", token: "fixture-work-token", ...extra };
  const old = store.create(input);
  if (state === "revoked") store.markRevoked(old.id, "unknown or revoked credential");
  else store.disconnect(old.id);
  now = new Date("2026-12-11T11:00:00Z");
  const current = store.create(input);
  return { store, previous: store.get(old.id)!, current };
}

it.each(["revoked", "disconnected"] as const)("status puts the current connection before its %s history", async state => {
  const { previous, current } = reconnected(state);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const text = String(out.mock.calls.at(-1)?.[0]);
  expect(text.startsWith(`${current.id}  `)).toBe(true);
  expect(text).toContain(`\n  Previous local connections:\n    ${previous.id}  `);
  expect(text).toContain(state);
  expect(text.split(previous.id)).toHaveLength(2);
  expect(text).not.toMatch(/same thread|disconnected by the account/);
});

it("status leaves ended connections standalone when there is no active replacement", async () => {
  const { store, previous, current } = reconnected("revoked");
  store.disconnect(current.id);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const text = String(out.mock.calls.at(-1)?.[0]);
  expect(text.split("\n").filter(line => line.startsWith("netb-")).map(line => line.split(" ")[0])).toEqual([previous.id, current.id]);
  expect(text).not.toContain("Previous local connections:");
});

it("status keeps the raw JSON, stored bindings and history unchanged", async () => {
  const { store } = reconnected("disconnected");
  const before = store.list();
  const raw = await app.request("/api/network/bindings").then(r => r.json());
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "status"]);
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toBe(JSON.stringify(raw, null, 2));
  expect(store.list()).toEqual(before);
});

it.each(["pending", "unconfirmed", "superseded"] as const)("history retains cleanup, conflict and %s provider-removal notices", async status => {
  const provider = { id: "fixture", installation: "local", participant: "alex" };
  const { store, previous, current } = reconnected("disconnected", { provider, removal: { revision: "r1", token: "fixture-removal-token" } });
  if (status !== "pending") store.reportProviderRemoval(previous.id, { provider, removalRevision: "r1", status });
  // Model cleanup still owed after the receipt, whose normal sweep would otherwise clear this flag.
  db.prepare("UPDATE network_bindings SET credential_cleanup_pending = 1 WHERE id = ?").run(previous.id);
  db.prepare(`INSERT INTO network_receipts (local_qitem_id, binding_id, hub_qitem_id, created_at, settled_at, outcome, last_error)
    VALUES ('qitem-history', ?, 'hub-history', '2026-12-11T10:00:00Z', '2026-12-11T10:01:00Z', 'closed_on_hub', 'closed elsewhere')`).run(previous.id);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const text = String(out.mock.calls.at(-1)?.[0]);
  expect(text.startsWith(`${current.id}  `)).toBe(true);
  expect(text).toContain(`Previous local connections:\n    ${previous.id}`);
  expect(text).toContain("credential cleanup pending; the connector will retry");
  expect(text).toContain(`provider removal ${status}`);
  expect(text).toContain("hub item hub-history was closed elsewhere before its result arrived; the result stays on qitem-history");
  expect(text).not.toMatch(/fixture-work-token|fixture-removal-token/);
});

const sameAccount = { installation: { id: "neti-fixture", name: "alex", account: "inst-current" } };
it("matches a renamed local seat by node and the same account/provider identity", async () => {
  const { previous, current } = reconnected("revoked", sameAccount);
  db.prepare("UPDATE network_bindings SET local_session = 'old-name@lab' WHERE id = ?").run(previous.id);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const text = String(out.mock.calls.at(-1)?.[0]);
  expect(text.startsWith(`${current.id}  `)).toBe(true);
  expect(text).toContain(`Previous local connections:\n    ${previous.id}  old-name@lab`);
});

// These are older-daemon or distinct-identity response shapes; do not infer continuity from the shared display name.
it.each([
  ["another network URL", { hubUrl: "https://hub.example/another-network/mcp" }],
  ["another hub seat", { hubSeat: "alex@other-network" }],
  ["another local node with the same name", { nodeId: "other-node" }],
  ["another local enrollment", { installationId: "neti-other" }],
  ["a replaced account installation", { accountInstallationId: "inst-old", provider: { id: "account", installation: "neti-fixture", participant: "alex", remoteInstallation: "inst-old" } }],
  ["another provider", { provider: { id: "other", installation: "neti-fixture", participant: "alex", remoteInstallation: "inst-current" } }],
  ["another provider installation", { provider: { id: "account", installation: "neti-other", participant: "alex", remoteInstallation: "inst-current" } }],
  ["another provider participant", { provider: { id: "account", installation: "neti-fixture", participant: "someone-else", remoteInstallation: "inst-current" } }],
  ["missing node identity", { nodeId: undefined }],
  ["missing enrollment metadata", { installationId: undefined }],
  ["unknown legacy account installation", { accountInstallationId: null }],
  ["missing provider metadata", { provider: undefined }],
  ["no creation time", { createdAt: undefined }],
  ["an invalid creation time", { createdAt: "unknown" }],
  ["the same creation time", { createdAt: "2026-12-11T11:00:00Z" }],
  ["a later ended record", { createdAt: "2026-12-11T12:00:00Z" }],
] as const)("keeps %s visible as a separate binding", async (_description, changes) => {
  const { previous, current } = reconnected("disconnected", sameAccount);
  app = new Hono();
  app.get("/api/network/bindings", c => c.json({ bindings: [current, { ...previous, ...changes, accountRemoval: "old-installation" }] }));
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const text = String(out.mock.calls.at(-1)?.[0]);
  expect(text).not.toContain("Previous local connections:");
  expect(text.split("\n").filter(line => line.startsWith("netb-")).map(line => line.split(" ")[0])).toEqual([current.id, previous.id]);
  expect(text).toContain("may still be listed under the old installation");
});

it("does not assign history to either of two ambiguous active bindings", async () => {
  const { previous, current } = reconnected("disconnected");
  app = new Hono();
  const other = { ...current, id: "netb-other-active" };
  app.get("/api/network/bindings", c => c.json({ bindings: [current, other, previous] }));
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const text = String(out.mock.calls.at(-1)?.[0]);
  expect(text).not.toContain("Previous local connections:");
  expect(text.split("\n").map(line => line.split(" ")[0])).toEqual([current.id, other.id, previous.id]);
});

// The hub's rig_team lists the asking participant too; `peers` leaves out exactly the binding's own hub seat.
function hubPeers(seats: Array<{ session: string; label?: string; unavailable?: string; caveat?: string | null }>, hostedMembers?: typeof seats) {
  app = new Hono();
  app.get("/api/network/bindings/:id/peers", (c) => c.json({ bindingId: c.req.param("id"), hubSeat: "alex@team",
    team: { rig: { name: "team" }, lead: { session: "lead@team" }, leadNote: "send work here", seats, ...(hostedMembers ? { hostedMembers } : {}) } }));
}

it("lists the hub's peers without the asking seat itself, in text and JSON", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  hubPeers([{ session: "lead@team", label: "the team lead" }, { session: "alex@team", label: "alex (the network owner's agent)" },
    { session: "alex@team-2" }], [{ session: "alex@team" }, { session: "helper@team", label: "a hosted helper" }]);
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toBe(["Peers alex@team can send to:", "  lead@team  the team lead", "  alex@team-2", "  helper@team  a hosted helper"].join("\n"));

  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture", "--json"]);
  const json = JSON.parse(String(out.mock.calls.at(-1)?.[0]));
  expect(json.team.seats.map((p: { session: string }) => p.session)).toEqual(["lead@team", "alex@team-2"]);
  expect(json.team.hostedMembers.map((p: { session: string }) => p.session)).toEqual(["helper@team"]);
  expect(json).toMatchObject({ bindingId: "netb-fixture", hubSeat: "alex@team", team: { rig: { name: "team" }, lead: { session: "lead@team" }, leadNote: "send work here" } });
  expect(process.exitCode).toBeUndefined();
});


it.each([
  ["unavailable", { unavailable: "Not connected since December 3, 2026. Requests wait until its person reconnects it.", caveat: "Fallback caveat." },
    "Not connected since December 3, 2026. Requests wait until its person reconnects it."],
  ["caveat only", { caveat: "Not connected now: requests wait until its person reconnects it." },
    "Not connected now: requests wait until its person reconnects it."],
  ["neither", {}, undefined],
] as const)("shows the hub's peer explanation (%s) in both peer lists", async (_kind, fields, explanation) => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const seat = { session: "lead@team", label: "the team lead", ...fields };
  const member = { session: "helper@team", label: "a helper", ...fields };
  hubPeers([seat], [member]);
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture"]);
  const note = explanation ? "  " + explanation : "";
  expect(String(out.mock.calls.at(-1)?.[0])).toBe([
    "Peers alex@team can send to:", "  lead@team  the team lead" + note, "  helper@team  a helper" + note,
  ].join("\n"));
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture", "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).team).toMatchObject({ seats: [seat], hostedMembers: [member] });
  expect(process.exitCode).toBeUndefined();
});

it("says the hub lists no peers when the only entry is the asking seat", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  hubPeers([{ session: "alex@team" }]);
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toBe("The hub lists no peers for alex@team.");
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture", "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).team).not.toHaveProperty("hostedMembers");
});

/** No seat to default to: no seat env and no tmux pane to read one from. */
function outsideASeat() {
  vi.stubEnv("OPENRIG_SESSION_NAME", "");
  vi.stubEnv("RIGGED_SESSION_NAME", "");
  vi.stubEnv("TMUX_PANE", "");
}

// Left out, the binding or seat is the calling seat, which the daemon resolves to that seat's binding.
it("lists the calling seat's peers when no binding or seat is named", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  hubPeers([{ session: "lead@team" }]);
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev-impl@lab");
  await cli().parseAsync(["node", "rig", "network", "peers", "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).bindingId).toBe("dev-impl@lab");
  expect(process.exitCode).toBeUndefined();
});

/** The whole CLI as `rig` runs it, its shared error path included: what the person sees, and the exit code. */
async function rigAsRun(args: string[]) {
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:1");
  const { createProgram } = await import("../src/index.js");
  const { runProgram } = await import("../src/cli-error.js");
  const out: string[] = [], err: string[] = [];
  let exited: number | undefined;
  const code = await runProgram(createProgram(), ["node", "rig", ...args], { out: (l) => out.push(l), err: (l) => err.push(l), exit: (c) => { exited = c; } });
  return { out, err, code: exited ?? code };
}

it("with no seat to default to, names the missing argument as a required one did: the plain line, or the JSON error with --json", async () => {
  outsideASeat();
  const plain = (name: string) => ({ out: [], err: [`error: missing required argument '${name}'`], code: 1 });
  const json = (name: string) => ({ out: [JSON.stringify({ ok: false, error: { code: "commander.missingArgument", message: `missing required argument '${name}'` } })], err: [], code: 1 });
  const ask = ["--id", "req-1", "--body-file", join(home, "missing.md")];
  expect(await rigAsRun(["network", "peers"])).toEqual(plain("binding-or-seat"));
  expect(await rigAsRun(["network", "peers", "--json"])).toEqual(json("binding-or-seat"));
  // One argument is the peer, so with no seat the binding or seat is what's missing; with none at all, the peer.
  expect(await rigAsRun(["network", "request", "lead@team", ...ask])).toEqual(plain("binding-or-seat"));
  expect(await rigAsRun(["network", "request", "lead@team", ...ask, "--json"])).toEqual(json("binding-or-seat"));
  expect(await rigAsRun(["network", "request", ...ask])).toEqual(plain("peer"));
  expect(await rigAsRun(["network", "request", ...ask, "--json"])).toEqual(json("peer"));
});

it("says the calling seat has no binding when it isn't connected", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev-impl@lab");
  await cli().parseAsync(["node", "rig", "network", "peers"]);
  expect(err.mock.calls.at(-1)?.[0]).toBe("No network binding or connected seat is named 'dev-impl@lab'. (binding_not_found)");
  expect(process.exitCode).toBe(1);
});

function hubRequests() {
  app = new Hono();
  app.post("/api/network/bindings/:id/requests", async (c) => c.json({ ref: c.req.param("id"), ...(await c.req.json()), state: "sent", message: "Sent." }, 201));
}

it("sends a request through the calling seat when only the peer is named, and through a named binding as before", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  hubRequests();
  const ask = join(home, "ask.md");
  writeFileSync(ask, "Summarize the open review.");
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev-impl@lab");

  await cli().parseAsync(["node", "rig", "network", "request", "lead@team", "--id", "req-1", "--body-file", ask, "--json"]);
  expect(posts.at(-1)?.url).toBe("/api/network/bindings/dev-impl%40lab/requests");
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toMatchObject({ ref: "dev-impl@lab", peer: "lead@team", requestId: "req-1", body: "Summarize the open review." });

  await cli().parseAsync(["node", "rig", "network", "request", "netb-fixture", "lead@team", "--id", "req-2", "--body-file", ask, "--json"]);
  expect(posts.at(-1)?.url).toBe("/api/network/bindings/netb-fixture/requests");
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toMatchObject({ ref: "netb-fixture", peer: "lead@team", requestId: "req-2" });
  expect(process.exitCode).toBeUndefined();
});

it("shows the binding or seat as optional in each verb's usage", () => {
  const network = networkCommand();
  const usage = (name: string) => network.commands.find((c) => c.name() === name)!.helpInformation().split("\n")[0];
  expect(usage("peers")).toBe("Usage: network peers [options] [binding-or-seat]");
  expect(usage("request")).toBe("Usage: network request [options] [binding-or-seat] [peer]");
});

 it("sends requesterOf instead of a peer name, through the own seat or explicit binding", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  hubRequests();
  const ask = join(home, "ask.md"); writeFileSync(ask, "Which audience?");
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev-impl@lab");
  for (const positional of [[], ["netb-fixture"]]) {
    await cli().parseAsync(["node", "rig", "network", "request", ...positional, "--requester-of", "work-1", "--id", "question-1", "--body-file", ask, "--json"]);
    const value = JSON.parse(String(out.mock.calls.at(-1)?.[0]));
    expect(value).toMatchObject({ ref: positional[0] ?? "dev-impl@lab", requesterOf: "work-1", requestId: "question-1", body: "Which audience?" });
    expect(value).not.toHaveProperty("peer");
  }
});


it("sends --human-questions-file's options with the request, and sends nothing when the file isn't JSON", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  hubRequests();
  const ask = join(home, "ask.md"); writeFileSync(ask, "Ship the draft? Yes or no.");
  const questions = [{ id: "ship", question: "Ship the draft?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }];
  const file = join(home, "questions.json"); writeFileSync(file, JSON.stringify(questions));
  vi.stubEnv("OPENRIG_SESSION_NAME", "worker-a@team");
  await cli().parseAsync(["node", "rig", "network", "request", "--requester-of", "work-1", "--id", "check-ask", "--body-file", ask, "--human-questions-file", file, "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toMatchObject({ requesterOf: "work-1", requestId: "check-ask", humanQuestions: questions });
  // Without the option, no humanQuestions field at all.
  await cli().parseAsync(["node", "rig", "network", "request", "needs-you:check-week1", "--id", "plain", "--body-file", ask, "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).not.toHaveProperty("humanQuestions");
  const before = posts.length;
  writeFileSync(file, "[{not json");
  await cli().parseAsync(["node", "rig", "network", "request", "needs-you:check-week1", "--id", "broken", "--body-file", ask, "--human-questions-file", file]);
  expect(posts).toHaveLength(before);
  expect(String(err.mock.calls.at(-1)?.[0])).toContain(`Can't read --human-questions-file ${file} as JSON`);
  expect(process.exitCode).toBe(1);
});

it.each([["null", "null"], ["{}", "a JSON object"], ['"Ship it?"', "a JSON string"]])("sends nothing when --human-questions-file holds %s, not a list of questions", async (content, named) => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  hubRequests();
  const ask = join(home, "ask.md"); writeFileSync(ask, "Ship the draft? Yes or no.");
  const file = join(home, "questions.json"); writeFileSync(file, content);
  vi.stubEnv("OPENRIG_SESSION_NAME", "worker-a@team");
  await cli().parseAsync(["node", "rig", "network", "request", "needs-you:check-week1", "--id", "check-ask", "--body-file", ask, "--human-questions-file", file]);
  expect(posts).toHaveLength(0);
  expect(String(err.mock.calls.at(-1)?.[0])).toBe(`--human-questions-file ${file} must hold a JSON array of questions, not ${named}. Nothing was sent.`);
  expect(process.exitCode).toBe(1);
});

it.each(["", "   "])("CR rejects supplied blank requesterOf %j without sending a peer request", async (value) => {
  hubRequests();
  const ask = join(home, "ask.md"); writeFileSync(ask, "Which audience?");
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev-impl@lab");
  const before = posts.length;
  await expect(cli().parseAsync(["node", "rig", "network", "request", "lead@team", `--requester-of=${value}`, "--id", "blank-requester", "--body-file", ask])).rejects.toThrow();
  expect(posts).toHaveLength(before);
});

it("enroll --share-inventory chooses to share, and rig network sharing shows and changes the choice", async () => {
  listed.clear();
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE, "--share-inventory"]);
  expect(process.exitCode).toBeUndefined();
  const enrolledText = String(out.mock.calls.at(-1)?.[0]);
  const id = /\((neti-[0-9a-f]{20})\)/.exec(enrolledText)![1]!;
  expect(enrolledText).toContain(`\nFleet inventory: shared with this network, so its account page shows this machine's registered machines, rigs and seats. To stop: rig network sharing ${id} off.`);
  await cli().parseAsync(["node", "rig", "network", "sharing", id]);
  expect(String(out.mock.calls.at(-1)?.[0])).toContain("Fleet inventory: shared with this network");
  await cli().parseAsync(["node", "rig", "network", "sharing", id, "off"]);
  expect(process.exitCode).toBeUndefined();
  expect(posts.at(-1)?.url).toBe(`/api/network/installations/${id}/sharing`);
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/not shared with this network, as you chose[\s\S]*asked to delete what it holds for this machine/);
  // rig network status shows the choice as it is now under the enrollment (CodeRabbit on #4394).
  await cli().parseAsync(["node", "rig", "network", "status"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toContain(`(${id})\n  Fleet inventory: not shared with this network, as you chose. To share it: rig network sharing ${id} on.`);
  await cli().parseAsync(["node", "rig", "network", "sharing", id, "auto"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toContain("not shared unless you choose to, except on a network you own");
  await cli().parseAsync(["node", "rig", "network", "sharing", id, "maybe"]);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toBe("'maybe' isn't a choice: use on, off or auto.");
  process.exitCode = undefined;
  await cli().parseAsync(["node", "rig", "network", "sharing", "nope"]);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toContain("No enrollment here is 'nope'");
});

it("rig network sharing names an enrollment as the daemon does: its id, its network's id or handle, then a label only one has", async () => {
  // Two networks at one site: Alpha's handle is the other's label, and both are labelled "Shared".
  const nets: Record<string, { id: string; handle: string; label: string }> = {
    "a.1": { id: "netalpha", handle: "beta", label: "Shared" }, "b.1": { id: "netbeta", handle: "hhbeta", label: "beta" },
  };
  const named = async (url: string, init: { method: string; body: string }) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body) as { code?: string };
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    const network = nets[body.code ?? ""];
    if (path === "/api/connector/enroll" && network) return reply(200, { installation: { id: `inst-${network.id}`, name: "lab" }, key: `oik1_${network.id}_key`, network });
    return reply(404, { error: "not_found" });
  };
  app = routesWith(null, named as never);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", "a.1", ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "enroll", "b.1", ...SITE]);
  // "beta" is Alpha's handle and Beta's label: the handle wins, as in the daemon.
  await cli().parseAsync(["node", "rig", "network", "sharing", "beta"]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/in Shared \(beta\)[\s\S]*rig network sharing neti-[0-9a-f]{20} on\./);
  await cli().parseAsync(["node", "rig", "network", "sharing", "Shared"]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/in Shared \(beta\)[\s\S]*rig network sharing neti-[0-9a-f]{20} on\./);
  nets["b.1"]!.label = "Shared";
  db.prepare("UPDATE network_installations SET network_label = 'Shared'").run();
  await cli().parseAsync(["node", "rig", "network", "sharing", "Shared"]);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toContain("names more than one enrollment here");
});

it.each([false, true])("a retryable local request failure is visible and exits nonzero (json=%s)", async json => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const message = "This call saved no request changes and did not attempt to create work on the hub. Safe to retry with the same id (--id req-retry), caller, connection, peer and unchanged body.";
  app = new Hono();
  app.post("/api/network/bindings/:id/requests", c => c.json({ error: "local_request_failed", message }, 503));
  const ask = join(home, "retry.md");
  writeFileSync(ask, "Review the release notes");
  await cli().parseAsync(["node", "rig", "network", "request", "netb-fixture", "lead@team", "--id", "req-retry", "--body-file", ask, ...(json ? ["--json"] : [])]);
  expect(process.exitCode).toBe(2);
  expect(out).not.toHaveBeenCalled();
  expect(err.mock.calls.at(-1)?.[0]).toBe(json ? JSON.stringify({ error: "local_request_failed", message }) : message + " (local_request_failed)");
});
