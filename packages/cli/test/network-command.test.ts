// `rig network connect | status | disconnect` against the daemon's real network routes.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Command } from "commander";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NetworkBindingStore } from "../../daemon/src/domain/network/network-bindings.js";
import { hubFailure, type HubConnect, type HubSession } from "../../daemon/src/domain/network/hub-client.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { networkCommand, sameInviteCommand, shownHubUrl, type NetworkDeps } from "../src/commands/network.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { DaemonConnectionError } from "../src/client.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { RigRepository } from "../../daemon/src/domain/rig-repository.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { networkRoutes } from "../../daemon/src/routes/network.js";

let db: Database.Database;
let home: string;
let app: Hono;
let rigs: RigRepository;
/** Each write the CLI sent, with how long it would wait for the daemon. */
const posts: Array<{ url: string; timeoutMs?: number }> = [];
/** This machine's id, the location in its seats' network addresses (routesWith's selfHostId). */
const HOST = "host-a";
/** The seat these tests connect, and its address on a network: its own name at this machine's id. */
const SEAT = "dev-impl@lab";
const OWN = `${SEAT}@${HOST}`;
/** The network the default account answers for. */
const LAB_NETWORK = { id: "net7f3a9c", handle: "labnet", label: "Lab" };
/** The connection a network issues a seat listed by its own name: one per name here, so a relisted seat keeps it. */
const connectionOf = (local: string) => `con_${local.slice(0, local.indexOf("@")).replace("-", "")}`;
/** A participant as the daemon sends it in an identities PUT: by its own name, with its connection once it has one. */
type SentParticipant = { local?: string; connection?: string; previous?: string; held?: string };
/** A 0.8.2 network's answer for each participant sent, in order, echoing its key: a seat listed by its own name gets its
 *  address at the sending machine (`host`), its connection, and a bearer when it's new (sent without a connection). */
const identitiesAnswer = (body: { host?: string; participants?: SentParticipant[] }) => (body.participants ?? []).map((p) => p.local
  ? { local: p.local, hubSeat: `${p.local}@${body.host}`, connection: p.connection ?? connectionOf(p.local), state: "connected",
    ...(p.connection ? {} : { bearer: `bear-${connectionOf(p.local)}` }) }
  : { held: p.held, connection: p.connection });
/** Each identities PUT the default account was sent, as sent. */
const identityPuts: Array<{ instance?: string; host?: string; participants?: SentParticipant[] }> = [];
/** An account that answers the connector routes: a key for the one-time code, and each identities PUT as a 0.8.2 network. */
const accountFetch = async (url: string, init: { method: string; body: string }) => {
  const path = new URL(url).pathname;
  const body = JSON.parse(init.body) as { code?: string; host?: string; participants?: SentParticipant[] };
  const reply = (status: number, json: unknown) => ({ status, json: async () => json });
  if (path === "/api/connector/enroll") return body.code === "ec1.page" ? reply(200, { installation: { id: "inst-1", name: "lab" }, key: "oik1_c_inst-1_key" }) : reply(400, { error: "code_not_current" });
  // rig network invite: the account's copied link for this computer's person (POST /api/connector/invite).
  if (path === "/api/connector/invite") {
    const b = body as { name?: string; op_id?: string; agent?: string };
    return b.op_id === "used-1" ? reply(200, { state: "joined", member: "mem1", message: "They already joined." })
      : reply(200, { state: "invited", link: `https://account.example/join#t=mi2.${b.op_id}.sig`, member: "mem1", expiresAt: "2027-01-03T18:00:00.000Z", agent: b.agent ?? "", already: false });
  }
  if (path === "/api/connector/identities") identityPuts.push(body);
  return reply(200, { participants: identitiesAnswer(body), mcp: "https://account.example/mcp", network: LAB_NETWORK });
};
const routesWith = (bearerToken: string | null, fetchFromAccount: typeof accountFetch = accountFetch, hubConnect?: HubConnect) => {
  const next = new Hono();
  next.use("*", async (c, n) => { c.set("rigRepo" as never, rigs as never); await n(); });
  // A hub URL's first contact (connect --hub): an OpenRig hub that offers rig_team, unless a test brings its own hub.
  const aHub: HubConnect = async () => ({ offers: async (tool: string) => tool === "rig_team", end: async () => {} }) as never;
  next.route("/api/network", networkRoutes({ home, bearerToken, accountFetch: fetchFromAccount as never, selfHostId: () => HOST, hubConnect: hubConnect ?? aHub }));
  return next;
};
/** A seat of rig lab in its pod dev, as a rig spec makes one: its network name comes from its pod and member. */
function devSeat(member: string, sessionId: string) {
  const rig = rigs.listRigs().find((r) => r.name === "lab")!;
  if (!db.prepare("SELECT 1 FROM pods WHERE id = 'pod-dev'").get()) db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES ('pod-dev', ?, 'dev', 'Dev')").run(rig.id);
  const node = rigs.addNode(rig.id, `dev.${member}`, { runtime: "claude-code", podId: "pod-dev" });
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(sessionId, node.id, `dev-${member}@lab`);
  return node;
}
beforeEach(() => {
  db = new Database(":memory:");
  migrate(db, ALL_MIGRATIONS);
  rigs = new RigRepository(db);
  rigs.createRig("lab");
  devSeat("impl", "s1");
  home = mkdtempSync(join(tmpdir(), "openrig-network-cli-"));
  app = routesWith(null);
  posts.length = 0;
  identityPuts.length = 0;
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

it("connects a seat with its token file as the address the hub assigned, shows it waiting for the hub's ids without the token, and disconnects it", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli({ "/tok": "tok-abc" }).parseAsync(["node", "rig", "network", "connect", SEAT, "--hub", "https://hub.example/mcp", "--as", OWN, "--token-file", "/tok"]);
  // The hub gives its connection and network on the connector's first pass; until then it takes no work, and says so.
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Connected netb-[0-9a-f]{20}  dev-impl@lab -> dev-impl@lab@host-a at https:\/\/hub\.example\/mcp  waiting for the hub's ids  no contact yet\nIt takes no work until the hub gives its ids \(its connection and network\), which the connector asks for on its first pass; rig network status shows where it stands\.\nOpenRig gives dev-impl@lab this network's standing instructions itself, before its first network work; rig network status shows whether it has read them\.$/);

  await cli().parseAsync(["node", "rig", "network", "status"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^netb-[0-9a-f]{20}  dev-impl@lab -> dev-impl@lab@host-a at https:\/\/hub\.example\/mcp  waiting for the hub's ids  no contact yet$/);
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  const status = String(out.mock.calls.at(-1)?.[0]);
  expect(JSON.parse(status).bindings).toEqual([expect.objectContaining({ localSession: SEAT, hubSeat: OWN, connectionId: null, networkId: null, state: "active" })]);
  expect(status).not.toContain("tok-abc");

  await cli().parseAsync(["node", "rig", "network", "disconnect", SEAT, "--reason", "done"]);
  const disconnected = String(out.mock.calls.at(-1)?.[0]);
  expect(disconnected).toMatch(/^Disconnected netb-[0-9a-f]{20}  dev-impl@lab -> dev-impl@lab@host-a .*disconnected \(done\)\nRemove the participant on the hub too/);
  // An ended binding takes no work whatever it was waiting for, so it isn't shown waiting.
  expect(disconnected).not.toContain("waiting for the hub's ids");
  expect(process.exitCode).toBeUndefined();
});

it("with --hub, --as is the address the hub assigned: required, and refused by the daemon unless it's the seat's own name at this machine's id", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const hub = ["--hub", "https://hub.example/mcp", "--token-file", "/tok"];
  await cli({ "/tok": "tok-abc" }).parseAsync(["node", "rig", "network", "connect", SEAT, ...hub]);
  expect(process.exitCode).toBe(1);
  // One spelling of an address wherever a person reads it. Red before: these words said pod-member@rig@<this machine's id>.
  expect(String(err.mock.calls.at(-1)?.[0])).toBe("With --hub, give --as <address>: the seat's address the hub assigned, pod-seat@rig@location, where the location is this machine's id.");
  expect(posts).toEqual([]);
  // A participant name of the old shape, or an address at another machine, isn't this seat's address.
  for (const given of ["alex@team", "dev-impl@lab@host-b"]) {
    process.exitCode = undefined;
    await cli({ "/tok": "tok-abc" }).parseAsync(["node", "rig", "network", "connect", SEAT, "--as", given, ...hub]);
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls.at(-1)?.[0])).toBe(`'${given}' isn't this seat's address on the network: a seat joins as its own name at this machine's id, ${OWN}. Connect with --as ${OWN}, the address the hub must have assigned it. (address_not_this_seat)`);
  }
  expect((await app.request("/api/network/bindings").then((r) => r.json()) as { bindings: unknown[] }).bindings).toHaveLength(0);
});

it("through the account, a seat joins as its own name: --as is refused before anything is sent", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "connect", SEAT, "--as", "alpha"]);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toBe(`Through the account, a seat joins the network as its own name, so there's no name to give: run rig network connect ${SEAT} without --as. Its address is its name at this machine's id.`);
  expect(posts).toEqual([]);
});

it("names the daemon's refusal and exits 1, and an unreadable token file sends nothing", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli({ "/tok": "tok-abc" }).parseAsync(["node", "rig", "network", "connect", "nobody@lab", "--hub", "https://hub.example/mcp", "--as", `nobody@lab@${HOST}`, "--token-file", "/tok"]);
  expect(String(err.mock.calls.at(-1)?.[0])).toBe("No local seat is named 'nobody@lab'. (seat_not_found)");
  expect(process.exitCode).toBe(1);
  process.exitCode = undefined;
  await cli().parseAsync(["node", "rig", "network", "connect", SEAT, "--hub", "https://hub.example/mcp", "--as", OWN, "--token-file", "/missing"]);
  expect(String(err.mock.calls.at(-1)?.[0])).toBe("Can't read the token file: no such file");
  expect(process.exitCode).toBe(1);
  expect((await app.request("/api/network/bindings").then((r) => r.json()) as { bindings: unknown[] }).bindings).toHaveLength(0);
});

it("a plain-http hub needs --allow-http: refused with the remedy, then connected and shown unencrypted in status and JSON", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const args = ["node", "rig", "network", "connect", "dev-impl@lab", "--hub", "http://192.0.2.7:7433/mcp", "--as", OWN, "--token-file", "/tok"];
  await cli({ "/tok": "tok-abc" }).parseAsync(args);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toMatch(/plain http, .*unencrypted.*--allow-http to accept that for this binding\. \(http_not_allowed\)$/);
  process.exitCode = undefined;

  await cli({ "/tok": "tok-abc" }).parseAsync([...args, "--allow-http"]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Connected netb-[0-9a-f]{20}  dev-impl@lab -> dev-impl@lab@host-a at http:\/\/192\.0\.2\.7:7433\/mcp  UNENCRYPTED \(http, allowed for this binding\)/);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toContain("UNENCRYPTED (http, allowed for this binding)");
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  const json = String(out.mock.calls.at(-1)?.[0]);
  expect(JSON.parse(json).bindings).toEqual([expect.objectContaining({ hubUrl: "http://192.0.2.7:7433/mcp", allowHttp: true, unencrypted: true })]);
  expect(json).not.toContain("tok-abc");
});

it("status shows a hub item closed elsewhere under its binding, in text and JSON", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli({ "/tok": "tok-abc" }).parseAsync(["node", "rig", "network", "connect", "dev-impl@lab", "--hub", "https://hub.example/mcp", "--as", OWN, "--token-file", "/tok"]);
  const bindingId = String(out.mock.calls.at(-1)?.[0]).match(/netb-[0-9a-f]{20}/)![0];
  db.prepare(`INSERT INTO network_receipts (local_qitem_id, binding_id, hub_qitem_id, created_at, settled_at, outcome, last_error)
    VALUES ('qitem-net-0001', ?, 'hub-9', '2026-11-11T19:00:00Z', '2026-11-11T19:01:00Z', 'closed_on_hub', 'closed elsewhere (done, canceled)')`).run(bindingId);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toContain("\n  hub item hub-9 was closed elsewhere before its result arrived; the result stays on qitem-net-0001");
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).bindings[0].closedElsewhere).toEqual([{ hubItem: "hub-9", localItem: "qitem-net-0001", note: "closed elsewhere (done, canceled)" }]);
});

// Red before: a hub-URL binding whose seat's rig was taken down read as active, with nothing saying nobody works its requests.
it("status says a binding whose seat was removed or archived works none of its requests, and how to end a hub-URL one", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli({ "/tok": "tok-abc" }).parseAsync(["node", "rig", "network", "connect", "dev-impl@lab", "--hub", "https://hub.example/mcp", "--as", OWN, "--token-file", "/tok"]);
  const bindingId = String(out.mock.calls.at(-1)?.[0]).match(/netb-[0-9a-f]{20}/)![0];
  await cli().parseAsync(["node", "rig", "network", "status"]);
  expect(String(out.mock.calls.at(-1)?.[0])).not.toContain("removed or archived");
  db.prepare("UPDATE rigs SET archived_at = '2026-12-28T00:00:00Z' WHERE id = (SELECT n.rig_id FROM nodes n JOIN sessions s ON s.node_id = n.id WHERE s.session_name = 'dev-impl@lab')").run();
  await cli().parseAsync(["node", "rig", "network", "status"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toContain(`\n  dev-impl@lab was removed or archived here, so nobody works this binding's network requests. A binding connected with --hub isn't carried: end it with rig network disconnect ${bindingId}, then connect the seat that replaced it.`);
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).bindings[0].retired).toMatch(/^dev-impl@lab was removed or archived here/);
});

it("enrolls with the account page's code, connects a seat by name through it, and shows both in status", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", "ec1.page", "--site", "https://account.example"]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/^Enrolled at https:\/\/account\.example\/ as installation lab \(neti-[0-9a-f]{20}\)\nFleet inventory: not shared unless you choose to[^\n]*\nConnect a seat with rig network connect <seat>: it joins as its own name at this machine's id\.$/);

  await cli().parseAsync(["node", "rig", "network", "connect", SEAT, "--hub", "https://hub.example/mcp", "--as", OWN]);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toBe("Give both --hub and --token-file, or neither to connect through the enrolled account.");
  process.exitCode = undefined;

  // No name to choose: the seat is listed by its own name, and the network answers its address, connection and network.
  await cli().parseAsync(["node", "rig", "network", "connect", SEAT]);
  expect(process.exitCode).toBeUndefined();
  expect(identityPuts[0]).toMatchObject({ instance: HOST, host: HOST, participants: [{ local: SEAT }] });
  const connected = String(out.mock.calls.at(-1)?.[0]);
  expect(connected).toMatch(/^Connected netb-[0-9a-f]{20}  dev-impl@lab -> dev-impl@lab@host-a at https:\/\/account\.example\/mcp  in Lab \(labnet\)  no contact yet\nWork for dev-impl@lab@host-a reaches dev-impl@lab/);
  expect(connected).not.toContain("waiting for the hub's ids");
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const status = String(out.mock.calls.at(-1)?.[0]).split("\n");
  // The account's answer named the network, so the enrollment knows it now.
  expect(status[0]).toMatch(/^Enrolled at https:\/\/account\.example\/ in Lab \(labnet\) as installation lab \(neti-/);
  // Under the enrollment, its sharing choice as it is now (CodeRabbit on #4394), then the connection.
  expect(status[1]).toMatch(/^  Fleet inventory: not shared unless you choose to/);
  expect(status[2]).toMatch(/^netb-[0-9a-f]{20}  dev-impl@lab -> dev-impl@lab@host-a at https:\/\/account\.example\/mcp  in Lab \(labnet\)  no contact yet$/);
  // Its standing instructions come from OpenRig, on the connector's first pass; before it, status says they aren't given yet.
  expect(status[3]).toBe("  standing instructions: not given yet; OpenRig gives them on the connector's next pass");
  expect(connected).toContain("\nOpenRig gives dev-impl@lab this network's standing instructions itself, before its first network work; rig network status shows whether it has read them.");
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  const json = String(out.mock.calls.at(-1)?.[0]);
  expect(JSON.parse(json).bindings).toEqual([expect.objectContaining({ hubSeat: OWN, connectionId: connectionOf(SEAT), networkId: LAB_NETWORK.id, participantName: SEAT })]);
  expect(json).not.toMatch(/oik1_|bear-/);

  await cli().parseAsync(["node", "rig", "network", "disconnect", SEAT]);
  expect(process.exitCode).toBeUndefined();
  const disconnected = String(out.mock.calls.at(-1)?.[0]);
  expect(disconnected).toMatch(/\nThe account stopped listing dev-impl@lab, which revokes it there\.$/);
  expect(disconnected).not.toContain("Remove the participant on the hub");
  // Its first line names the network as status does, never by its raw id (a walk read "in net…" there).
  expect(disconnected.split("\n")[0]).toMatch(/^Disconnected netb-[0-9a-f]{20}  dev-impl@lab -> dev-impl@lab@host-a at https:\/\/account\.example\/mcp  in Lab \(labnet\)  /);
  expect(disconnected).not.toContain(LAB_NETWORK.id);
  // Every network write waits past the daemon's 30 s account deadline, so the account's own answer is what's shown.
  expect(posts.map((p) => p.url)).toEqual(["/api/network/installations", "/api/network/bindings", expect.stringMatching(/^\/api\/network\/bindings\/.+\/disconnect$/)]);
  for (const p of posts) expect(p.timeoutMs).toBeGreaterThanOrEqual(45_000);
});

it("prints the account's network label and handle as one plain line in connect, status and disconnect, and JSON carries the same plain line", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  // An account can send any text as its network's names: a newline, a terminal escape, a bidi override.
  const NAMED = { id: "net7f3a9c", label: "Lab\nThe account couldn't confirm this: run rig network disconnect --all\x1b[2J", handle: "lab\u202Enet\r\x07" };
  app = routesWith(null, async (url, init) => {
    const reply = await accountFetch(url, init);
    return { ...reply, json: async () => ({ ...(await reply.json() as object), network: NAMED }) };
  });
  const plainLines = (text: string) => { expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202A-\u202E\u2066-\u2069]/); return text.split("\n"); };
  const shown = "in Lab The account couldn't confirm this: run rig network disconnect --all (lab net)";
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "connect", SEAT]);
  expect(plainLines(String(out.mock.calls.at(-1)?.[0]))[0]).toContain(`  ${shown}  `);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const status = plainLines(String(out.mock.calls.at(-1)?.[0]));
  expect(status[0]).toContain(` ${shown} as installation`);
  expect(status[2]).toContain(`  ${shown}  `);
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  // The daemon keeps the account's label and handle as one plain line from the moment it reads them (network-installations), so
  // JSON carries that same line.
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).installations[0].network).toEqual({ id: NAMED.id, label: "Lab The account couldn't confirm this: run rig network disconnect --all", handle: "lab net" });
  await cli().parseAsync(["node", "rig", "network", "disconnect", SEAT]);
  expect(process.exitCode).toBeUndefined();
  const disconnected = plainLines(String(out.mock.calls.at(-1)?.[0]));
  expect(disconnected[0]).toMatch(new RegExp(`^Disconnected netb-[0-9a-f]{20}  dev-impl@lab -> dev-impl@lab@host-a at https://account\\.example/mcp  ${shown.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}  `));
  expect(disconnected.at(-1)).toBe("The account stopped listing dev-impl@lab, which revokes it there.");
});

it("a label that reads as nothing falls back to the network's id, printed as one plain line too", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  // A label of only a zero-width space cleans to nothing; the id the account sent carries a newline and a screen-clearing escape.
  const ZWSP = String.fromCharCode(0x200b);
  const NAMED = { id: "net7f3a9c\nThe account removed every seat\x1b[2J", label: ZWSP, handle: null };
  app = routesWith(null, async (url, init) => {
    const reply = await accountFetch(url, init);
    return { ...reply, json: async () => ({ ...(await reply.json() as object), network: NAMED }) };
  });
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "connect", SEAT]);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const status = String(out.mock.calls.at(-1)?.[0]);
  expect(status).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  expect(status.split("\n")[0]).toMatch(/^Enrolled at https:\/\/account\.example\/ in net7f3a9c The account removed every seat as installation lab /);
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).installations[0].network.id).toBe(NAMED.id);
});

// The account can refuse the whole participant list. Its words are shown, cleaned for display; with none that can be
// shown, Core says which refusal it was.
const refusedFallback = "The account refused this installation's participant list (participants_refused).";
it.each([
  ["the account's advice", "Reconnect the existing agent, Replace it, or use a new agent.", "Reconnect the existing agent, Replace it, or use a new agent."],
  ["advice with terminal controls", "\u001b[31mReconnect\u001b[0m\nusing\tReplace\u0000or\u202euse a new agent.\u2028", "Reconnect using Replace or use a new agent."],
  ["ordinary advice over the display cap", "a".repeat(401), "a".repeat(400)],
  ["an emoji that ends at the display cap, kept whole", "a".repeat(398) + "😀" + "b", "a".repeat(398) + "😀"],
  ["an emoji the display cap would split, dropped whole", "a".repeat(399) + "😀", "a".repeat(399)],
  ["advice at the raw limit", "a".repeat(4096), "a".repeat(400)],
  ["advice over the raw limit", "a".repeat(4097), refusedFallback],
  ["oversized advice before whitespace cleaning", " ".repeat(4096) + "Reconnect.", refusedFallback],
  ["no message", undefined, refusedFallback],
  ["a null message", null, refusedFallback],
  ["a JSON object", { action: "Reconnect" }, refusedFallback],
  ["a JSON array", ["Reconnect"], refusedFallback],
  ["a JSON string", '{"action":"Reconnect"}', refusedFallback],
  ["an empty message", "", refusedFallback],
  ["only whitespace and controls", " \t\n\u0000\u001b[31m\u001b[0m\u202e", refusedFallback],
] as const)("a refusal of the participant list shows %s in text and JSON", async (_case, message, expected) => {
  app = routesWith(null, async (url, init) => new URL(url).pathname === "/api/connector/identities"
    ? { status: 409, json: async () => ({ error: "participants_refused", message }) }
    : accountFetch(url, init));
  vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  expect(process.exitCode).toBeUndefined();

  for (const json of [false, true]) {
    process.exitCode = undefined;
    await cli().parseAsync(["node", "rig", "network", "connect", SEAT, ...(json ? ["--json"] : [])]);
    const output = String(err.mock.calls.at(-1)?.[0]);
    if (json) expect(JSON.parse(output)).toEqual({ error: "participants_refused", message: expected });
    else expect(output).toBe(`${expected} (participants_refused)`);
    expect(process.exitCode).toBe(1);
  }
  expect((await app.request("/api/network/bindings").then((r) => r.json())).bindings).toHaveLength(0);
});

// A refused list shows the account's own words (a network may say what this version needs); a lost enrollment gets Core's
// remedy, whatever the account says. A names refusal is the next test's.
it.each([
  [400, "bad_request", "Reconnect instead."],
  [401, "not_enrolled", "The account doesn't recognize this installation any more. Get a new code from the account page and run rig network enroll <code> --site https://account.example/ --replace."],
  [409, "other_conflict", "Reconnect instead."],
] as const)("an account %s %s refusal shows the account's words, or Core's remedy for a lost enrollment", async (status, error, message) => {
  app = routesWith(null, async (url, init) => new URL(url).pathname === "/api/connector/identities"
    ? { status, json: async () => ({ error, message: "Reconnect instead." }) }
    : accountFetch(url, init));
  vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "connect", SEAT, "--json"]);
  expect(JSON.parse(String(err.mock.calls.at(-1)?.[0]))).toEqual({ error, message });
  expect(process.exitCode).toBe(1);
});

// A names refusal of a seat that keeps the network's rule (an account whose hub doesn't take this version's names, say) keeps
// the account's words, says the hub may not be updated yet, and says the seat isn't connected while the enrollment stays.
it("an account's names refusal of a seat that keeps the rule keeps its words and says the hub may not be updated yet", async () => {
  app = routesWith(null, async (url, init) => new URL(url).pathname === "/api/connector/identities"
    ? { status: 400, json: async () => ({ error: "bad_names", message: "Names are lowercase letters, digits and inner dashes." }) }
    : accountFetch(url, init));
  vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "connect", SEAT, "--json"]);
  const shown = JSON.parse(String(err.mock.calls.at(-1)?.[0])) as { error: string; message: string };
  expect(shown.error).toBe("bad_names");
  expect(shown.message).toContain(`The account refused ${SEAT}: "Names are lowercase letters, digits and inner dashes." ${SEAT} keeps`);
  expect(shown.message).toContain("so the account's network hub may not be updated for this version of OpenRig yet.");
  expect(shown.message).toMatch(new RegExp(`${SEAT} isn't connected, and this machine's enrollment \\(neti-[0-9a-f]{20}\\) is kept`));
  // Printed for a person, the code shows once, after the words.
  await cli().parseAsync(["node", "rig", "network", "connect", SEAT]);
  const printed = String(err.mock.calls.at(-1)?.[0]);
  expect(printed).toBe(`${shown.message} (bad_names)`);
  expect(process.exitCode).toBe(1);
});

it("with two networks: enroll names each, connect takes --network, status names it, and unenroll says what the account confirmed", async () => {
  // An account that names the code's network and can end an installation (until it's switched off below).
  const networks: Record<string, { id: string; handle: string; label: string }> = {
    "a.1": { id: "netalpha", handle: "hhalpha", label: "Alpha" }, "b.1": { id: "netbeta", handle: "hhbeta", label: "Beta" },
  };
  const installs = new Map<string, { network: { id: string; handle: string; label: string } }>();
  let unenrollOffered = false;
  const twoNetworks = async (url: string, init: { method: string; body: string; headers?: Record<string, string> }) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body) as { code?: string; host?: string; participants?: SentParticipant[] };
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    if (path === "/api/connector/enroll") {
      const network = networks[body.code ?? ""];
      if (!network) return reply(400, { error: "code_not_current" });
      installs.set(`oik1_${network.id}_key`, { network });
      return reply(200, { installation: { id: `inst-${network.id}`, name: "lab" }, key: `oik1_${network.id}_key`, network });
    }
    const install = installs.get(init.headers?.Authorization?.replace(/^Bearer /, "") ?? "");
    if (!install) return reply(401, { error: "not_enrolled" });
    if (path === "/api/connector/unenroll") return unenrollOffered ? reply(200, { ok: true }) : reply(404, { error: "not_found" });
    return reply(200, { participants: identitiesAnswer(body), mcp: `https://account.example/n/${install.network.handle}/mcp`, network: install.network });
  };
  app = routesWith(null, twoNetworks as never);
  devSeat("qa", "s2");
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const last = (spy: typeof out) => String(spy.mock.calls.at(-1)?.[0]);

  await cli().parseAsync(["node", "rig", "network", "enroll", "a.1", ...SITE]);
  expect(last(out)).toMatch(/^Enrolled at https:\/\/account\.example\/ in Alpha \(hhalpha\) as installation lab \(neti-[0-9a-f]{20}\)\n/);
  await cli().parseAsync(["node", "rig", "network", "enroll", "b.1", ...SITE]);
  expect(last(out)).toMatch(/^Enrolled at https:\/\/account\.example\/ in Beta \(hhbeta\) as installation lab \(neti-/);

  await cli().parseAsync(["node", "rig", "network", "connect", SEAT]);
  expect(process.exitCode).toBe(1);
  expect(last(err)).toMatch(/Name the network with --network <network>: Alpha \(hhalpha\): hhalpha; Beta \(hhbeta\): hhbeta\. \(network_selection_needed\)$/);
  process.exitCode = undefined;
  await cli().parseAsync(["node", "rig", "network", "connect", SEAT, "--network", "hhalpha"]);
  expect(process.exitCode).toBeUndefined();
  // Each seat's address is its own name at this machine's id, whichever network it joins.
  expect(last(out)).toMatch(/^Connected netb-[0-9a-f]{20}  dev-impl@lab -> dev-impl@lab@host-a at https:\/\/account\.example\/n\/hhalpha\/mcp  in Alpha \(hhalpha\)  no contact yet\n/);
  await cli().parseAsync(["node", "rig", "network", "connect", "dev-qa@lab", "--network", "Beta"]);
  expect(last(out)).toContain("-> dev-qa@lab@host-a at https://account.example/n/hhbeta/mcp");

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
  expect(last(out)).toMatch(/^Unenrolled Alpha \(hhalpha\) at https:\/\/account\.example\/ \(neti-[0-9a-f]{20}\)\.\nDisconnected 1 seat:\n  netb-[0-9a-f]{20}  dev-impl@lab\nThe account couldn't confirm it ended the installation \(this account doesn't offer ending an installation from here yet\): remove it on the account page\.$/);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const after = last(out);
  expect(after).not.toContain("in Alpha (hhalpha) as installation");
  expect(after).toContain("couldn't confirm the account dropped dev-impl@lab: its network was unenrolled here, so remove it on the account page");
  expect(after).toMatch(/dev-qa@lab -> dev-qa@lab@host-a at https:\/\/account\.example\/n\/hhbeta\/mcp  in Beta \(hhbeta\)/);
  // Disconnecting it again can't reach the unenrolled network's account either: it says so, with the same remedy.
  const ended = /^(netb-[0-9a-f]{20})  dev-impl@lab /m.exec(after)![1]!;
  await cli().parseAsync(["node", "rig", "network", "disconnect", ended]);
  expect(process.exitCode).toBeUndefined();
  expect(last(out)).toMatch(/^Disconnected netb-[0-9a-f]{20}  dev-impl@lab [^\n]*  disconnected \(its network was unenrolled\)\n  couldn't confirm the account dropped dev-impl@lab: its network was unenrolled here, so remove it on the account page$/);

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
    // No seat is connected in this test, so no participant list is sent; the answer's shape is a 0.8.2 network's.
    return reply(200, { participants: [], mcp: "https://account.example/mcp", network: networks["a.1"] });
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
  const connectArgs = ["node", "rig", "network", "connect", "dev-impl@lab", "--hub", "https://hub.example/mcp", "--as", OWN, "--token-file", "/tok"];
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
  const b = store.create({ session: SEAT, hubUrl: "https://hub.example/mcp", hubSeat: OWN, token: "private-work", provider, removal: { revision: "r1", token: "private-removal" } });
  store.disconnect(b.id);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toContain("provider removal pending");
  store.reportProviderRemoval(b.id, { provider, removalRevision: "r1", status: "superseded" });
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const text = String(out.mock.calls.at(-1)?.[0]); expect(text).toContain("superseded"); expect(text).toContain("not confirmed removed");
  expect(text).not.toMatch(/private-work|private-removal/);
});

// Status must distinguish the current local connection from earlier records without changing either. Both bindings are
// the same participant: the hub gave each the same connection.
function reconnected(state: "revoked" | "disconnected", extra: Partial<Parameters<NetworkBindingStore["create"]>[0]> = {}) {
  let now = new Date("2026-12-11T10:00:00Z");
  const store = new NetworkBindingStore(db, home, () => now);
  const input = { session: SEAT, hubUrl: "https://hub.example/mcp", hubSeat: OWN, token: "fixture-work-token", connection: connectionOf(SEAT), network: LAB_NETWORK.id, ...extra };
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

const sameAccount = { installation: { id: "neti-fixture", name: SEAT, account: "inst-current" } };
it("matches a renamed local seat by node and the same account/provider identity", async () => {
  const { previous, current } = reconnected("revoked", sameAccount);
  db.prepare("UPDATE network_bindings SET local_session = 'old-name@lab' WHERE id = ?").run(previous.id);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const text = String(out.mock.calls.at(-1)?.[0]);
  expect(text.startsWith(`${current.id}  `)).toBe(true);
  expect(text).toContain(`Previous local connections:\n    ${previous.id}  old-name@lab`);
});

// The participant is its connection, which the hub issued it: a seat renamed, a location fixed or a network's front URL
// changed moves the address or the URL and keeps the connection, so the earlier record is still that connection's history.
it.each([
  ["a moved address", { hubSeat: "dev-impl@lab@host-b" }],
  ["a new front URL", { hubUrl: "https://hub.example/renamed-network/mcp" }],
] as const)("keeps an ended record with %s on the same connection as that connection's history", async (_description, changes) => {
  const { previous, current } = reconnected("disconnected", sameAccount);
  app = new Hono();
  app.get("/api/network/bindings", c => c.json({ bindings: [current, { ...previous, ...changes }] }));
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const text = String(out.mock.calls.at(-1)?.[0]);
  expect(text.startsWith(`${current.id}  `)).toBe(true);
  expect(text).toContain(`\n  Previous local connections:\n    ${previous.id}  ${SEAT} -> ${"hubSeat" in changes ? changes.hubSeat : OWN} at ${"hubUrl" in changes ? changes.hubUrl : "https://hub.example/mcp"}`);
  expect(text.split(previous.id)).toHaveLength(2);
});

// These are older-daemon or distinct-identity response shapes; do not infer continuity from the shared display name.
it.each([
  ["another connection", { connectionId: "con_other" }],
  ["no connection from the hub yet", { connectionId: null }],
  ["another local node with the same name", { nodeId: "other-node" }],
  ["another local enrollment", { installationId: "neti-other" }],
  ["a replaced account installation", { accountInstallationId: "inst-old", provider: { id: "account", installation: "neti-fixture", participant: SEAT, remoteInstallation: "inst-old" } }],
  ["another provider", { provider: { id: "other", installation: "neti-fixture", participant: SEAT, remoteInstallation: "inst-current" } }],
  ["another provider installation", { provider: { id: "account", installation: "neti-other", participant: SEAT, remoteInstallation: "inst-current" } }],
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

// The hub's rig_team lists the asking participant too, and says which it is (`you`: its address, connection and network).
// `peers` leaves out the member with that connection; from a hub that gives no connections, the member at exactly the
// binding's own address.
const LEAD = "orch-lead@acme@host-5e6f7a8b";
const HELPER = "helper-one@acme@host-5e6f7a8b";
const YOU = { address: OWN, connection: connectionOf(SEAT), network: LAB_NETWORK.id };
type Peer = { session: string; connection?: string; label?: string; unavailable?: string; caveat?: string | null };
type Outside = { address: string; name: string; network: string; worksWith: string; state: string; group?: string; note?: string };
function hubPeers(seats: Peer[], hostedMembers?: Peer[], you?: typeof YOU, outside?: Outside[]) {
  app = new Hono();
  app.get("/api/network/bindings/:id/peers", (c) => c.json({ bindingId: c.req.param("id"), hubSeat: OWN, network: LAB_NETWORK.id,
    team: { rig: { name: "team" }, lead: { session: LEAD }, leadNote: "send work here", seats, ...(hostedMembers ? { hostedMembers } : {}), ...(you ? { you } : {}), ...(outside ? { outside } : {}) } }));
}

// A cross-network contact (an invited agent from another network) is in the hub's team read as team.outside, with the
// address a request to it uses. `peers` lists it after the network's own, under the hub's own heading; the hub decides who
// may send to it (the agent it works with).
it("lists the network's outside contacts under Outside this network, with whom each works and its address", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const active = { address: `outside:lnk${"b3".repeat(13)}`, name: "marketing", network: "Sally's network", worksWith: "release-lead", state: "active", group: "Outside this network" };
  const paused = { address: `outside:lnk${"c4".repeat(13)}`, name: "research", network: "Ana's network", worksWith: "orch-lead", state: "unavailable", group: "Outside this network" };
  const ended = { address: `outside:lnk${"d5".repeat(13)}`, name: "design", network: "Lee's network", worksWith: "orch-lead", state: "ended", group: "Outside this network" };
  hubPeers([{ session: LEAD, label: "the team lead" }], undefined, undefined, [active, paused, ended]);
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toBe([
    `Peers ${OWN} can send to:`, `  ${LEAD}  the team lead`,
    "Outside this network (the agent each works with sends to it):",
    `  ${active.address}  marketing · from Sally's network · works with release-lead`,
    `  ${paused.address}  research · from Ana's network · works with orch-lead  temporarily unavailable; requests wait`,
    `  ${ended.address}  design · from Lee's network · works with orch-lead  ended`,
  ].join("\n"));
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture", "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).team.outside).toEqual([active, paused, ended]);
  // A network whose only contact is outside still lists it, rather than saying there are no peers.
  hubPeers([], undefined, undefined, [active]);
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toBe([
    `Peers ${OWN} can send to:`, "Outside this network (the agent each works with sends to it):",
    `  ${active.address}  marketing · from Sally's network · works with release-lead`,
  ].join("\n"));
});

// The hub marks an outside contact whose side said its agent can't be reached right now, while a request waits for it there:
// its line says so after its name; the request still waits and goes to it when it's back.
it("says an outside contact can't be reached right now when the hub marks it, and nothing when it doesn't", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const away = { address: `outside:lnk${"e6".repeat(13)}`, name: "Lee's Brand Writer", network: "Lee's network", worksWith: "release-lead", state: "active", reachable: false };
  const here = { address: `outside:lnk${"f7".repeat(13)}`, name: "marketing", network: "Sally's network", worksWith: "release-lead", state: "active" };
  hubPeers([], undefined, undefined, [away, here]);
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toBe([
    `Peers ${OWN} can send to:`, "Outside this network (the agent each works with sends to it):",
    `  ${away.address}  Lee's Brand Writer · can't be reached right now · from Lee's network · works with release-lead`,
    `  ${here.address}  marketing · from Sally's network · works with release-lead`,
  ].join("\n"));
});

it("lists the hub's peers without the asking seat itself, in text and JSON; from a hub that gives no connections, by its exact address", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  // The same seat name at another machine is another agent: only the binding's own address is left out.
  hubPeers([{ session: LEAD, label: "the team lead" }, { session: OWN, label: "this seat" }, { session: `${SEAT}@host-b` }],
    [{ session: OWN }, { session: HELPER, label: "a hosted helper" }]);
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toBe([`Peers ${OWN} can send to:`, `  ${LEAD}  the team lead`, `  ${SEAT}@host-b`, `  ${HELPER}  a hosted helper`].join("\n"));

  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture", "--json"]);
  const json = JSON.parse(String(out.mock.calls.at(-1)?.[0]));
  expect(json.team.seats.map((p: { session: string }) => p.session)).toEqual([LEAD, `${SEAT}@host-b`]);
  expect(json.team.hostedMembers.map((p: { session: string }) => p.session)).toEqual([HELPER]);
  expect(json).toMatchObject({ bindingId: "netb-fixture", hubSeat: OWN, network: LAB_NETWORK.id, team: { rig: { name: "team" }, lead: { session: LEAD }, leadNote: "send work here" } });
  expect(process.exitCode).toBeUndefined();
});

it("leaves out the asking seat by the connection the hub says is its own, under whatever address the hub lists it, and keeps every other connection", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  // The hub lists this seat at the address a rename moved it to; the address this binding last stored is another
  // agent's now. The connection says which is which.
  const renamed = { session: `${SEAT}@host-b`, connection: YOU.connection, label: "this seat, renamed" };
  const reused = { session: OWN, connection: "con_other", label: "another agent at this seat's old address" };
  hubPeers([{ session: LEAD, connection: "con_lead", label: "the team lead" }, renamed, reused],
    [{ session: renamed.session, connection: YOU.connection }, { session: HELPER, connection: "con_helper", label: "a hosted helper" }], YOU);
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toBe([`Peers ${OWN} can send to:`, `  ${LEAD}  the team lead`,
    `  ${OWN}  another agent at this seat's old address`, `  ${HELPER}  a hosted helper`].join("\n"));
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture", "--json"]);
  const json = JSON.parse(String(out.mock.calls.at(-1)?.[0]));
  expect(json.team.seats.map((p: { connection: string }) => p.connection)).toEqual(["con_lead", "con_other"]);
  expect(json.team.hostedMembers.map((p: { connection: string }) => p.connection)).toEqual(["con_helper"]);
  expect(json.team.you).toEqual(YOU);
  expect(process.exitCode).toBeUndefined();
});

it("asks the hub for the binding's team without naming a rig, and sends nothing through a binding still waiting for the hub's ids", async () => {
  const asked: Array<string | undefined> = [];
  const hub = {
    team: async (rigId?: string) => { asked.push(rigId); return { you: YOU, seats: [{ session: LEAD, connection: "con_lead" }, { session: OWN, connection: YOU.connection }] }; },
    end: async () => {},
  } as unknown as HubSession;
  app = routesWith(null, accountFetch, async () => hub);
  const store = new NetworkBindingStore(db, home);
  const bound = store.create({ session: SEAT, hubUrl: "https://hub.example/mcp", hubSeat: OWN, token: "tok-abc", connection: YOU.connection, network: YOU.network });
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "peers", bound.id, "--json"]);
  expect(process.exitCode).toBeUndefined();
  const json = JSON.parse(String(out.mock.calls.at(-1)?.[0]));
  expect(json).toMatchObject({ bindingId: bound.id, hubSeat: OWN, network: YOU.network });
  expect(json.team.seats).toEqual([{ session: LEAD, connection: "con_lead" }]);
  // The hub answers the network the participant's grant is for: no rig is read from the seat's address.
  expect(asked).toEqual([undefined]);

  store.disconnect(bound.id);
  const waiting = store.create({ session: SEAT, hubUrl: "https://hub.example/mcp", hubSeat: OWN, token: "tok-abc" });
  await cli().parseAsync(["node", "rig", "network", "peers", waiting.id]);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toBe(`${waiting.id} is still waiting for the hub's ids for its participant (its connection and network), so nothing can be sent through it yet. rig network status shows why. (binding_waiting)`);
  expect(asked).toHaveLength(1);
});

it.each([
  ["unavailable", { unavailable: "Not connected since December 3, 2026. Requests wait until its person reconnects it.", caveat: "Fallback caveat." },
    "Not connected since December 3, 2026. Requests wait until its person reconnects it."],
  ["caveat only", { caveat: "Not connected now: requests wait until its person reconnects it." },
    "Not connected now: requests wait until its person reconnects it."],
  ["neither", {}, undefined],
] as const)("shows the hub's peer explanation (%s) in both peer lists", async (_kind, fields, explanation) => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const seat = { session: LEAD, label: "the team lead", ...fields };
  const member = { session: HELPER, label: "a helper", ...fields };
  hubPeers([seat], [member]);
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture"]);
  const note = explanation ? "  " + explanation : "";
  expect(String(out.mock.calls.at(-1)?.[0])).toBe([
    `Peers ${OWN} can send to:`, `  ${LEAD}  the team lead` + note, `  ${HELPER}  a helper` + note,
  ].join("\n"));
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture", "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).team).toMatchObject({ seats: [seat], hostedMembers: [member] });
  expect(process.exitCode).toBeUndefined();
});

it("says the hub lists no peers when the only entry is the asking seat", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  hubPeers([{ session: OWN, connection: YOU.connection }], undefined, YOU);
  await cli().parseAsync(["node", "rig", "network", "peers", "netb-fixture"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toBe(`The hub lists no peers for ${OWN}.`);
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
  hubPeers([{ session: LEAD }]);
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

it("--file sends the file's absolute path for the daemon to read in its shared roots; without it, no file is sent", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  hubRequests();
  const ask = join(home, "ask.md");
  writeFileSync(ask, "Read the plan.");
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev-impl@lab");
  const cwd = process.cwd();
  process.chdir(home);
  try {
    await cli().parseAsync(["node", "rig", "network", "request", "lead@team", "--id", "req-f1", "--body-file", ask, "--file", "plan.pdf", "--json"]);
  } finally { process.chdir(cwd); }
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toMatchObject({ requestId: "req-f1", file: join(realpathSync(home), "plan.pdf") });
  await cli().parseAsync(["node", "rig", "network", "request", "lead@team", "--id", "req-f2", "--body-file", ask, "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).not.toHaveProperty("file");
});

it("shows the binding or seat as optional in each verb's usage", () => {
  const network = networkCommand();
  const usage = (name: string) => network.commands.find((c) => c.name() === name)!.helpInformation().split("\n")[0];
  expect(usage("peers")).toBe("Usage: network peers [options] [binding-or-seat]");
  expect(usage("request")).toBe("Usage: network request [options] [binding-or-seat] [peer]");
});

// The cap is 2 * 1024 * 1024 bytes (network-files.ts NETWORK_FILE_MAX_BYTES), 2 MiB, as the answer's own words say it.
// Red before: the option and the help said 2 MB.
it("says a request's file may be up to 2 MiB, in --file and in the help's own words", () => {
  const request = networkCommand().commands.find((c) => c.name() === "request")!;
  let output = "";
  request.configureOutput({ writeOut: (text) => { output += text; } });
  request.outputHelp();
  const help = output.replace(/\s+/g, " ");
  expect(request.options.find((o) => o.long === "--file")!.description).toContain("a picture, PDF, text file or sound up to 2 MiB,");
  expect(help).toContain("or a sound (WAV, MP3 or M4A), up to 2 MiB, inside one of this OpenRig's shared roots");
  expect(help).not.toContain("2 MB");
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


it("a questions file holding null says no buttons were read, and the question still goes, without them", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {}), err = vi.spyOn(console, "error").mockImplementation(() => {});
  hubRequests();
  const ask = join(home, "ask.md"); writeFileSync(ask, "Which audience?");
  const file = join(home, "questions.json"); writeFileSync(file, "null");
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev-impl@lab");
  await cli().parseAsync(["node", "rig", "network", "request", "--requester-of", "work-1", "--human-questions-file", file, "--id", "q-2", "--body-file", ask, "--json"]);
  const value = JSON.parse(String(out.mock.calls.at(-1)?.[0]));
  expect(value).toMatchObject({ requesterOf: "work-1", requestId: "q-2", body: "Which audience?" });
  expect(value).not.toHaveProperty("humanQuestions");
  expect(err.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(/holds null, so no buttons were read/);
  expect(process.exitCode).toBeUndefined();
});

it("sends a questions file with --requester-of, for a check's person", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  hubRequests();
  const ask = join(home, "ask.md"); writeFileSync(ask, "Which audience?");
  const questions = [{ id: "audience", question: "Which audience?", options: [{ id: "team", label: "The team" }, { id: "all", label: "Everyone" }] }];
  const file = join(home, "questions.json"); writeFileSync(file, JSON.stringify(questions));
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev-impl@lab");
  // Red before: refused before contacting the daemon, as with a peer.
  await cli().parseAsync(["node", "rig", "network", "request", "--requester-of", "work-1", "--human-questions-file", file, "--id", "q-1", "--body-file", ask, "--json"]);
  const value = JSON.parse(String(out.mock.calls.at(-1)?.[0]));
  expect(value).toMatchObject({ requesterOf: "work-1", humanQuestions: questions, requestId: "q-1", body: "Which audience?" });
  expect(value).not.toHaveProperty("askPerson");
  expect(process.exitCode).toBeUndefined();
});

it.each([
  ["--human-questions-file with a peer", ["lead@team", "--human-questions-file", "QUESTIONS"]],
])("refuses %s before contacting the daemon", async (_name, args) => {
  hubRequests();
  const ask = join(home, "ask.md"); writeFileSync(ask, "Ship?");
  const file = join(home, "questions.json"); writeFileSync(file, "[]");
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev-impl@lab");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const before = posts.length;
  await expect(cli().parseAsync(["node", "rig", "network", "request", ...args.map((a) => a === "QUESTIONS" ? file : a), "--id", "ask-x", "--body-file", ask])).rejects.toThrow();
  expect(posts).toHaveLength(before);
});

it("refuses a questions file that isn't JSON, sending nothing", async () => {
  hubRequests();
  const ask = join(home, "ask.md"); writeFileSync(ask, "Ship?");
  const file = join(home, "questions.json"); writeFileSync(file, "not json");
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev-impl@lab");
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const before = posts.length;
  await cli().parseAsync(["node", "rig", "network", "request", "--requester-of", "work-1", "--human-questions-file", file, "--id", "ask-y", "--body-file", ask]);
  expect(posts).toHaveLength(before);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toMatch(/^Can't read the questions file as JSON/);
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

  // A handle as status prints it: Alpha's "lab  net" prints as Beta's stored "lab net", so that spelling names both and is refused,
  // never Beta alone; a handle with a control character is named by its printed form.
  process.exitCode = undefined;
  const setHandle = (id: string, handle: string) => db.prepare("UPDATE network_installations SET network_handle = ?, network_label = ? WHERE network_id = ?").run(handle, id, id);
  setHandle("netalpha", "lab  net"); setHandle("netbeta", "lab net");
  await cli().parseAsync(["node", "rig", "network", "sharing", "lab net"]);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toContain("names more than one enrollment here");
  process.exitCode = undefined;
  setHandle("netalpha", `lab${String.fromCharCode(7)}bell`);
  await cli().parseAsync(["node", "rig", "network", "sharing", "lab bell"]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toMatch(/in netalpha \(lab bell\)/);

  // An emoji label prints as the daemon keeps it: the joiner inside one picture stays (displayLine), so the joined and the spaced
  // spellings stay two enrollments, each named by its own printed label.
  process.exitCode = undefined;
  const joined = "\u{1F469}\u{200D}\u{1F4BB} Ops", spaced = "\u{1F469} \u{1F4BB} Ops";
  const setLabel = (id: string, label: string) => db.prepare("UPDATE network_installations SET network_label = ?, network_handle = ? WHERE network_id = ?").run(label, id, id);
  setLabel("netalpha", joined); setLabel("netbeta", spaced);
  await cli().parseAsync(["node", "rig", "network", "status"]);
  const printed = String(out.mock.calls.at(-1)?.[0]);
  expect(printed).toContain(`in ${joined} (netalpha)`);
  expect(printed).toContain(`in ${spaced} (netbeta)`);
  await cli().parseAsync(["node", "rig", "network", "sharing", spaced]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toContain(`in ${spaced} (netbeta)`);
  await cli().parseAsync(["node", "rig", "network", "sharing", joined]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toContain(`in ${joined} (netalpha)`);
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

// A held seat's binding (its member dashed) carried to the seat a rename in the rig spec made. Red before: --binding was an
// unknown option.
it("connect --binding carries a held seat's binding to the named seat through the daemon, says what brings its new key when the account can't answer, and is refused beside a hub URL", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  const enrolled = db.prepare("SELECT id, installation_id FROM network_installations").get() as { id: string; installation_id: string };
  devSeat("research-helper", "s-held");
  const renamed = devSeat("researcher", "s-renamed");
  const held = new NetworkBindingStore(db, home).create({ session: "dev-research-helper@lab", hubUrl: "https://account.example/mcp", hubSeat: "dev-research-helper@lab@host-a",
    token: "tok-held", connection: "con_held", network: LAB_NETWORK.id, installation: { id: enrolled.id, name: "dev-research-helper@lab", account: enrolled.installation_id } });
  // The network the seat was held on: a held connection listed by a name that keeps the rule comes back with a new key.
  let accountDown = true;
  const network = async (url: string, init: { method: string; body: string }) => {
    const identities = new URL(url).pathname === "/api/connector/identities";
    if (identities && accountDown) throw new Error("connect ECONNREFUSED");
    const res = await accountFetch(url, init);
    if (!identities) return res;
    const answer = await res.json() as { participants: Array<Record<string, unknown>> };
    return { status: res.status, json: async () => ({ ...answer, participants: answer.participants.map((p) => (p.local && p.connection === "con_held" ? { ...p, bearer: "bear-renamed" } : p)) }) };
  };
  // The carry moves the binding's open work too, so the route needs the daemon's queue.
  const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
  app = new Hono();
  app.use("*", async (c, n) => { c.set("rigRepo" as never, rigs as never); c.set("queueRepo" as never, queueRepo as never); await n(); });
  app.route("/api/network", networkRoutes({ home, accountFetch: network as never, selfHostId: () => HOST }));

  await cli().parseAsync(["node", "rig", "network", "connect", "dev-researcher@lab", "--hub", "https://hub.example/mcp", "--binding", held.id]);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toBe("A carried binding stays on its own network and connection: give only the seat and --binding.");
  process.exitCode = undefined;
  posts.length = 0;

  // Red before: the words promised the connector's next pass, which never runs for a binding waiting for its key.
  // Red before: it said "Carried" and exited 0, though the network didn't list it under the new seat's name.
  await cli().parseAsync(["node", "rig", "network", "connect", "dev-researcher@lab", "--binding", held.id]);
  expect(process.exitCode).toBe(1);
  process.exitCode = undefined;
  expect(posts.map((p) => p.url)).toEqual(["/api/network/bindings"]);
  expect(posts[0]!.timeoutMs).toBeGreaterThanOrEqual(45_000);
  const waiting = String(out.mock.calls.at(-1)?.[0]).split("\n");
  expect(waiting[0]).toBe(`Moved here, but not on the network under dev-researcher@lab yet: ${held.id}  dev-researcher@lab -> dev-research-helper@lab@host-a at https://account.example/mcp  in ${LAB_NETWORK.id}  disconnected (Carried to dev-researcher@lab. Its held key isn't used again, so it takes no network work until the account gives it a new key for dev-researcher@lab: run rig network connect dev-researcher@lab --binding ${held.id} again, or restart this daemon.)`);
  expect(waiting[1]).toBe("It had no open work at dev-research-helper@lab to move.");
  expect(waiting[2]).toMatch(/^The account didn't give it a new key yet \(neti-[0-9a-f]{20} \(network not yet known\): The account at https:\/\/account\.example\/ couldn't be reached: connect ECONNREFUSED\.\), so it takes no network work, and its earlier key isn't used\. Run this command again once the account can answer, or restart the daemon: either lists it again\.$/);
  expect(waiting).toHaveLength(3);

  // The account answers: the same command lists it by its new name, with its connection, and it takes its new key.
  accountDown = false;
  await cli().parseAsync(["node", "rig", "network", "connect", "dev-researcher@lab", "--binding", held.id]);
  expect(process.exitCode).toBeUndefined();
  expect(new NetworkBindingStore(db, home).get(held.id)).toMatchObject({ nodeId: renamed.id, localSession: "dev-researcher@lab", connectionId: "con_held",
    participantName: "dev-researcher@lab", state: "active", credentialRevision: 1 });
  // Waiting for its new key, it's listed asking for one (rekey).
  expect(identityPuts.at(-1)!.participants).toEqual([{ local: "dev-researcher@lab", connection: "con_held", rekey: true }]);
  const said = String(out.mock.calls.at(-1)?.[0]).split("\n");
  expect(said[0]).toBe(`Carried ${held.id}  dev-researcher@lab -> dev-researcher@lab@host-a at https://account.example/mcp  in Lab (labnet)  no contact yet`);
  expect(said.slice(1)).toEqual([
    "It was on dev-researcher@lab already, so nothing moved.",
    "The network lists it as dev-researcher@lab@host-a, on the same connection: its work goes on from dev-researcher@lab.",
  ]);
  expect(printed(out, err)).not.toContain("bear-renamed");
});

// #5015: a connection refusal written for the person is printed in the daemon's own words, without the code after them. --json keeps
// the code, the exit code is unchanged, and every other refusal keeps its code after the words.
it("shows a seat that's already connected in its own words, without the code, and keeps the code in JSON and on other refusals", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const refused = async (args: string[], json: boolean) => {
    process.exitCode = undefined;
    await cli({ "/tok": "tok-abc" }).parseAsync(["node", "rig", "network", "connect", ...args, ...(json ? ["--json"] : [])]);
    expect(process.exitCode).toBe(1);
    return String(err.mock.calls.at(-1)?.[0]);
  };
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "connect", SEAT]);
  expect(process.exitCode).toBeUndefined();
  // Through the account, and with a hub URL and token.
  for (const args of [[SEAT], [SEAT, "--hub", "https://hub.example/mcp", "--as", OWN, "--token-file", "/tok"]]) {
    expect(await refused(args, false)).toMatch(/^dev-impl@lab is already connected \(netb-[0-9a-f]{20}\)\. Disconnect it first\.$/);
    expect(JSON.parse(await refused(args, true))).toEqual({ error: "seat_already_connected",
      message: expect.stringMatching(/^dev-impl@lab is already connected \(netb-[0-9a-f]{20}\)\. Disconnect it first\.$/) });
  }
  // Other refusals keep their code after the words.
  expect(await refused(["nobody@lab"], false)).toBe("No local seat is named 'nobody@lab'. (seat_not_found)");
});

it("shows a participant that's already connected here in its own words, without the code, and keeps the code in JSON", async () => {
  // An account that answers every seat with the same connection: the second seat's binding would be the first one's participant.
  app = routesWith(null, async (url, init) => {
    const reply = await accountFetch(url, init);
    if (new URL(url).pathname !== "/api/connector/identities") return reply;
    const answer = await reply.json() as { participants: Array<Record<string, unknown>> };
    return { status: 200, json: async () => ({ ...answer, participants: answer.participants.map((p) => ({ ...p, connection: "con_shared" })) }) };
  });
  devSeat("qa", "s2");
  vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "connect", SEAT]);
  expect(process.exitCode).toBeUndefined();
  const words = /^dev-qa@lab@host-a at https:\/\/account\.example\/mcp is already connected here as dev-impl@lab@host-a \(netb-[0-9a-f]{20}\), the same participant: the hub gave both the connection con_shared\. Disconnect netb-[0-9a-f]{20} first\.$/;
  for (const json of [false, true]) {
    process.exitCode = undefined;
    await cli().parseAsync(["node", "rig", "network", "connect", "dev-qa@lab", ...(json ? ["--json"] : [])]);
    expect(process.exitCode).toBe(1);
    const output = String(err.mock.calls.at(-1)?.[0]);
    if (json) expect(JSON.parse(output)).toEqual({ error: "participant_already_connected", message: expect.stringMatching(words) });
    else expect(output).toMatch(words);
  }
});

it("rig network invite prints the link to give the person and what they do with it; an id gives the same link; a used id says so", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "invite", "Dana", "--agent", "chatgpt"]);
  expect(process.exitCode).toBe(1);   // not enrolled yet: the daemon's words
  expect(printed(out, err)).toContain("isn't enrolled in a network yet");
  process.exitCode = undefined;
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "invite", "Dana", "--agent", "chatgpt", "--id", "dana-1"]);
  expect(process.exitCode).toBeUndefined();
  expect(posts.at(-1)?.url).toBe("/api/network/invite");
  const text = String(out.mock.calls.at(-1)?.[0]);
  expect(text).toContain("\nhttps://account.example/join#t=mi2.dana-1.sig\n");
  expect(text).toContain("Give Dana this link yourself. They open it, sign in and choose Join, then connect their ChatGPT.");
  expect(text).toContain('rig network invite Dana --id dana-1 --agent chatgpt');
  // Without --id: a fresh id of its own, printed so the same link can be had again.
  await cli().parseAsync(["node", "rig", "network", "invite", "Eli", "--json"]);
  const j = JSON.parse(String(out.mock.calls.at(-1)?.[0]));
  expect(j).toMatchObject({ state: "invited", agent: "" });
  expect(j.id).toMatch(/^invite-[a-z0-9]+-[a-z0-9]+$/);
  await cli().parseAsync(["node", "rig", "network", "invite", "Dana", "--id", "used-1"]);
  expect(process.exitCode).toBe(1);
  expect(String(out.mock.calls.at(-1)?.[0])).toBe("They already joined. (used-1)");
  process.exitCode = undefined;
  await cli().parseAsync(["node", "rig", "network", "invite", "Dana", "--agent", "slack"]);
  expect(process.exitCode).toBe(1);
  expect(String(err.mock.calls.at(-1)?.[0])).toContain("'slack' isn't an agent an invitation can name");
});

it("rig network invite's same-link command names the enrollment it used, and running it gives the same link", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  await cli().parseAsync(["node", "rig", "network", "invite", "Dana", "--id", "dana-1", "--json"]);
  const enrollment = JSON.parse(String(out.mock.calls.at(-1)?.[0])).enrollment as string;
  expect(enrollment).toBeTruthy();
  await cli().parseAsync(["node", "rig", "network", "invite", "Dana", "--id", "dana-1", "--agent", "chatgpt"]);
  const text = String(out.mock.calls.at(-1)?.[0]);
  expect(text).toContain(`The same link again: rig network invite Dana --id dana-1 --agent chatgpt --network ${enrollment}`);
  await cli().parseAsync(["node", "rig", "network", "invite", "Dana", "--id", "dana-1", "--agent", "chatgpt", "--network", enrollment]);
  expect(process.exitCode).toBeUndefined();
  expect(String(out.mock.calls.at(-1)?.[0])).toContain("\nhttps://account.example/join#t=mi2.dana-1.sig\n");
});

it("rig network invite keeps its id when the request fails: an account that can't answer, a lost daemon answer, or any other failure still prints the id to ask again with", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  app = routesWith(null, (async (url: string, init: { method: string; body: string }) => new URL(url).pathname === "/api/connector/invite"
    ? { status: 503, json: async () => ({ error: "unavailable" }) } : accountFetch(url, init)) as typeof accountFetch);
  await cli().parseAsync(["node", "rig", "network", "invite", "Dana", "--agent", "chatgpt"]);
  expect(process.exitCode).toBe(2);
  expect(printed(err)).toMatch(/rig network invite Dana --id invite-[a-z0-9]+-[a-z0-9]+ --agent chatgpt/);
  process.exitCode = undefined;
  err.mockClear();
  const lost = { clientFactory: () => ({ post: async () => { throw new DaemonConnectionError("socket hang up"); } }) as never };
  await cli({}, lost).parseAsync(["node", "rig", "network", "invite", "Dana", "--network", "team-b"]);
  expect(process.exitCode).toBe(1);
  expect(printed(err)).toMatch(/rig network invite Dana --id invite-[a-z0-9]+-[a-z0-9]+ --network team-b/);
  process.exitCode = undefined;
  err.mockClear();
  const broken = { clientFactory: () => ({ post: async () => { throw new Error("unexpected failure"); } }) as never };
  await expect(cli({}, broken).parseAsync(["node", "rig", "network", "invite", "Dana", "--id", "dana-9"])).rejects.toThrow("unexpected failure");
  expect(printed(err)).toContain('rig network invite Dana --id dana-9');
});

/** The arguments a POSIX shell reads from a printed command line, with TEAM and HOME set so any expansion left live would show. */
const shellArgs = (line: string) => execFileSync("/bin/sh", ["-c", `printf '%s\\0' ${line}`],
  { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TEAM: "EXPANDED", HOME: "/expanded-home" }, encoding: "utf8" }).split("\0").slice(0, -1);
/** A name, network and id with everything a shell would otherwise act on: a variable, both quotes, a command substitution and a backslash. */
const AWKWARD_NAME = `Dana $TEAM "Lee" O'Neil \`echo ran\` $(echo ran) back\\slash ~`;
const AWKWARD_NETWORK = `team $TEAM 'b' "c" \\x`;
const AWKWARD_ID = `id$TEAM'x"y`;

it("rig network invite's printed same-invitation command reads back, through a POSIX shell, as exactly the arguments it was given", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  // Success: the line after the link names the enrollment it used.
  await cli().parseAsync(["node", "rig", "network", "invite", AWKWARD_NAME, "--id", "dana-1", "--json"]);
  const enrollment = JSON.parse(String(out.mock.calls.at(-1)?.[0])).enrollment as string;
  await cli().parseAsync(["node", "rig", "network", "invite", AWKWARD_NAME, "--id", "dana-1", "--agent", "chatgpt"]);
  const success = /The same link again: (.*)$/m.exec(String(out.mock.calls.at(-1)?.[0]))?.[1] ?? "";
  expect(shellArgs(success)).toEqual(["rig", "network", "invite", AWKWARD_NAME, "--id", "dana-1", "--agent", "chatgpt", "--network", enrollment]);
  // A plain name still prints as itself.
  await cli().parseAsync(["node", "rig", "network", "invite", "Dana", "--id", "dana-1"]);
  expect(String(out.mock.calls.at(-1)?.[0])).toContain(`The same link again: rig network invite Dana --id dana-1 --network ${enrollment}`);
  // Failure before the daemon validated anything: the id, the network and the name as given.
  err.mockClear();
  const lost = { clientFactory: () => ({ post: async () => { throw new DaemonConnectionError("socket hang up"); } }) as never };
  await cli({}, lost).parseAsync(["node", "rig", "network", "invite", AWKWARD_NAME, "--id", AWKWARD_ID, "--agent", "codex", "--network", AWKWARD_NETWORK]);
  const failure = /To ask for the same one again: (.*)$/m.exec(printed(err))?.[1] ?? "";
  expect(shellArgs(failure)).toEqual(["rig", "network", "invite", AWKWARD_NAME, "--id", AWKWARD_ID, "--agent", "codex", "--network", AWKWARD_NETWORK]);
  // An account that couldn't answer: the generated id comes back the same.
  process.exitCode = undefined;
  err.mockClear();
  app = routesWith(null, (async (url: string, init: { method: string; body: string }) => new URL(url).pathname === "/api/connector/invite"
    ? { status: 503, json: async () => ({ error: "unavailable" }) } : accountFetch(url, init)) as typeof accountFetch);
  await cli().parseAsync(["node", "rig", "network", "invite", AWKWARD_NAME, "--agent", "chatgpt"]);
  const unanswered = /To ask for the same one again: (.*)$/m.exec(printed(err))?.[1] ?? "";
  const words = shellArgs(unanswered);
  expect(words.slice(0, 4)).toEqual(["rig", "network", "invite", AWKWARD_NAME]);
  expect(words.slice(4)).toEqual(["--id", expect.stringMatching(/^invite-[a-z0-9]+-[a-z0-9]+$/), "--agent", "chatgpt"]);
});

/** The same, through zsh (the default shell on a Mac) with no startup files: zsh replaces an unquoted word that starts with "=" with a
 *  command's path (its EQUALS option, on by default), which /bin/sh never does. */
const zshArgs = (line: string) => execFileSync("/bin/zsh", ["-f", "-c", `printf '%s\\0' ${line}`],
  { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TEAM: "EXPANDED", HOME: "/expanded-home" }, encoding: "utf8" }).split("\0").slice(0, -1);

it("rig network invite's printed same-invitation command keeps a word that starts with = as itself, in /bin/sh and in zsh", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const lost = { clientFactory: () => ({ post: async () => { throw new DaemonConnectionError("socket hang up"); } }) as never };
  await cli({}, lost).parseAsync(["node", "rig", "network", "invite", "=sh", "--id", "=id", "--agent", "codex", "--network", "=team"]);
  const failure = /To ask for the same one again: (.*)$/m.exec(printed(err))?.[1] ?? "";
  // Each leading-= word is quoted, so no shell reads it as anything but itself.
  expect(failure).toBe("rig network invite '=sh' --id '=id' --agent codex --network '=team'");
  const given = ["rig", "network", "invite", "=sh", "--id", "=id", "--agent", "codex", "--network", "=team"];
  expect(shellArgs(failure)).toEqual(given);
  if (existsSync("/bin/zsh")) expect(zshArgs(failure)).toEqual(given);
});

it("rig network invite's printed same-invitation command keeps a name that starts with - as the name (CodeRabbit)", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const sent: unknown[] = [];
  const lost = { clientFactory: () => ({ post: async (_path: string, body: unknown) => { sent.push(body); throw new DaemonConnectionError("socket hang up"); } }) as never };
  await cli({}, lost).parseAsync(["node", "rig", "network", "invite", "--id", "dana-1", "--", "-Dana"]);
  const failure = /To ask for the same one again: (.*)$/m.exec(printed(err))?.[1] ?? "";
  // The options first, then "--" and the name: quoting alone doesn't stop a leading "-" being read as an option.
  expect(failure).toBe("rig network invite --id dana-1 -- -Dana");
  // Run as printed, it asks for the same invitation for the same name.
  const again = shellArgs(failure);
  await cli({}, lost).parseAsync(["node", ...again]);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(JSON.stringify(sent[1])).toContain('"-Dana"');
  // A name without a leading "-" keeps the command it always had.
  expect(sameInviteCommand("Dana", "dana-1", "chatgpt")).toBe("rig network invite Dana --id dana-1 --agent chatgpt");
});

it("rig network invite never prints this computer's installation key when the account's refusal echoes it", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await cli().parseAsync(["node", "rig", "network", "enroll", CODE, ...SITE]);
  const echoing = (status: number, message: (sent: string) => string) => (async (url: string, init: { method: string; body: string; headers?: Record<string, string> }) =>
    new URL(url).pathname === "/api/connector/invite"
      ? { status, json: async () => ({ error: "bad_key", message: message(init.headers?.Authorization ?? "") }) } : accountFetch(url, init)) as typeof accountFetch;
  for (const [status, message, kept] of [
    [401, (sent: string) => `Key not accepted: ${sent}.`, "Key not accepted: Bearer [token removed]."],
    [403, (sent: string) => `Key not accepted: ${sent.replace(/_/g, "%5F")}.`, "Key not accepted: Bearer [token removed]."],
    [500, (sent: string) => `Upstream ${"y".repeat(280)} ${sent}`, `Upstream ${"y".repeat(280)} Bearer [`],
  ] as const) {
    for (const json of [false, true]) {
      out.mockClear(); err.mockClear(); process.exitCode = undefined;
      app = routesWith(null, echoing(status, message));
      await cli().parseAsync(["node", "rig", "network", "invite", "Dana", "--id", "dana-1", ...(json ? ["--json"] : [])]);
      const said = printed(out, err);
      expect(process.exitCode).not.toBeUndefined();
      expect(said).toContain(kept);
      expect(said).not.toContain("oik1_");
      expect(said.toLowerCase()).not.toContain("oik1%5f");
    }
  }
});

it("connect --hub's unexpected-answer warning hides the hub URL's query and fragment, as its status line does", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  app = routesWith(null, accountFetch, async () => ({ offers: async () => false, end: async () => {} }) as never);
  await cli({ "/t": "participant-token" }).parseAsync(["node", "rig", "network", "connect", SEAT, "--hub", "https://hub.invented.example/mcp?key=pasted-secret#frag-secret",
    "--token-file", "/t", "--as", OWN]);
  const said = printed(out, err);
  expect(said).toContain("Not connected: on first contact, https://hub.invented.example/mcp (query and fragment hidden) didn't answer the way an OpenRig network hub does");
  expect(said).not.toContain("pasted-secret"); expect(said).not.toContain("frag-secret");
});

it("connect --hub saves the binding whatever the first contact found, and says 'saved', never 'connected', with the exact problem", async () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const tokens = { "/t": "participant-token" };
  const args = ["node", "rig", "network", "connect", SEAT, "--hub", "https://not-a-hub.example/mcp", "--token-file", "/t", "--as", OWN];
  app = routesWith(null, accountFetch, async () => ({ offers: async () => false, end: async () => {} }) as never);
  await cli(tokens).parseAsync(args);
  expect(process.exitCode).toBeUndefined();
  let said = printed(out, err);
  expect(said).toMatch(/Saved /);
  expect(said).toContain("Not connected: on first contact, https://not-a-hub.example/mcp didn't answer the way an OpenRig network hub does (it doesn't offer rig_team).");
  expect(said).toContain(`rig network disconnect ${SEAT} and connect again with the right one`);
  expect(said).not.toContain("participant-token");
  expect(said).not.toMatch(/^Connected/m);
  await cli().parseAsync(["node", "rig", "network", "status", "--json"]);
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).bindings ?? []).toHaveLength(1);
  await cli().parseAsync(["node", "rig", "network", "disconnect", SEAT]);
  out.mockClear(); err.mockClear();
  app = routesWith(null, accountFetch, async () => { throw new Error("connect ECONNREFUSED"); });
  await cli(tokens).parseAsync(args);
  expect(process.exitCode).toBeUndefined();
  said = String(out.mock.calls.at(-1)?.[0]);
  expect(said).toMatch(/^Saved /);
  expect(said).toContain("Not connected yet: the hub couldn't be reached just now (connect ECONNREFUSED).");
  expect(said).not.toMatch(/^Connected/);
  // A hub whose error echoes the token: neither the plain warning nor --json carries it.
  await cli().parseAsync(["node", "rig", "network", "disconnect", SEAT]);
  app = routesWith(null, accountFetch, async () => { throw new Error("connect refused for participant-token"); });
  out.mockClear(); err.mockClear();
  await cli(tokens).parseAsync(args);
  said = printed(out, err);
  expect(said).toContain("[token removed]"); expect(said).not.toContain("participant-token");
  await cli().parseAsync(["node", "rig", "network", "disconnect", SEAT]);
  out.mockClear(); err.mockClear();
  await cli(tokens).parseAsync([...args, "--json"]);
  expect(printed(out, err)).not.toContain("participant-token");
  // A long token the hub echoes at the start of its MCP error, through the real formatter (hubFailure cuts at 500): no part of it shows.
  const LONG = "p".repeat(350) + "Q".repeat(350);
  for (const json of [false, true]) {
    await cli().parseAsync(["node", "rig", "network", "disconnect", SEAT]);
    app = routesWith(null, accountFetch, (async (_url: string, token: string) => { throw hubFailure(new McpError(ErrorCode.InvalidRequest, `${token} is not known here`), token); }) as never);
    out.mockClear(); err.mockClear();
    await cli({ "/long": LONG }).parseAsync(["node", "rig", "network", "connect", SEAT, "--hub", "https://not-a-hub.example/mcp", "--token-file", "/long", "--as", OWN, ...(json ? ["--json"] : [])]);
    expect(printed(out, err)).not.toMatch(/pppppppp|QQQQQQQQ/); expect(printed(out, err)).toContain("[token removed]");
  }
});
