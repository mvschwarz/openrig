import { afterAll, afterEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { ProcessCensus } from "../src/domain/process-census.js";
import { CodexThreadIdResolver } from "../src/domain/codex-thread-id.js";
import { sessionAdminRoutes } from "../src/routes/sessions.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// Set the daemon home before importing the route, including its old module-scoped resolver.
// Only process/pane observations are scripted; both native SQLite lookups and the HTTP route are real.
const homes = await vi.hoisted(async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "generation-codex-home-"));
  const daemon = path.join(root, "daemon"); fs.mkdirSync(daemon);
  const previous = process.env.CODEX_HOME; process.env.CODEX_HOME = daemon;
  return { root, daemon, previous };
});
afterAll(() => {
  if (homes.previous === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = homes.previous;
  rmSync(homes.root, { recursive: true, force: true });
});
const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) close();
  rmSync(homes.daemon, { recursive: true, force: true }); mkdirSync(homes.daemon);
});
const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const startedAt = "Sun Sep  6 23:52:32 2026", start = Math.floor(Date.parse(startedAt) / 1000);
type Selection = "account" | "member" | "rig" | "daemon";

function nativeRecords(home: string, id: string) {
  mkdirSync(home, { recursive: true });
  const logs = new Database(join(home, "logs_2.sqlite"));
  logs.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)");
  logs.prepare("INSERT INTO logs (ts,ts_nanos,process_uuid,thread_id) VALUES (?,0,'pid:20:fixture',?)").run(start + 1, id);
  logs.close();
  const state = new Database(join(home, "state_5.sqlite"));
  state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, rollout_path TEXT)");
  // The same UUID exists in each home's state DB: using the right logs but an unqualified state lookup is insufficient.
  for (const thread of [A, B]) {
    const file = join(home, `${thread}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: thread } }) + "\n"
      + JSON.stringify({ marker: home }) + "\n");
    state.prepare("INSERT INTO threads VALUES (?,'cli',?)").run(thread, file);
  }
  state.close();
}

function fixture(selection: Selection = "member") {
  const root = mkdtempSync(join(homes.root, "seat-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = { account: join(root, "account"), member: join(root, "member"), rig: join(root, "rig"), daemon: homes.daemon };
  for (const [key, home] of Object.entries(paths)) nativeRecords(home, key === selection ? A : B);
  const db = createAllMigrationsTestDb(); cleanup.push(() => db.close());
  const repo = new RigRepository(db), rig = repo.createRig("generation-home"), node = repo.addNode(rig.id, "worker", { runtime: "codex" });
  if (selection !== "daemon") db.prepare("UPDATE rigs SET env_json=? WHERE id=?").run(JSON.stringify({ CODEX_HOME: paths.rig }), rig.id);
  if (selection === "member" || selection === "account") db.prepare("UPDATE nodes SET env_json=? WHERE id=?").run(JSON.stringify({ CODEX_HOME: paths.member }), node.id);
  if (selection === "account") db.prepare("UPDATE nodes SET account_home=? WHERE id=?").run(paths.account, node.id);
  const registry = new SessionRegistry(db), sessionName = "worker@generation-home";
  const session = registry.registerSession(node.id, sessionName); registry.updateStatus(session.id, "running");
  registry.updateResumeToken(session.id, "codex_id", B); // The saved token is deliberately not the live thread.
  registry.updateBinding(node.id, { tmuxSession: sessionName, tmuxPane: "%1" });
  new SeatIdentityStore(db).upsert({ nodeId: node.id, sessionName, verdict: "verified", evidenceSource: "pane_process", reason: null,
    observedAt: new Date().toISOString(), evidence: { registeredPane: "%1", observedPanePid: 10, observedPid: 20, observedCommand: "codex", matchedLayer: 1 } });
  const processes = [{ pid: 10, ppid: 1, command: "zsh", startedAt }, { pid: 20, ppid: 10, command: "codex", startedAt }];
  const census = vi.spyOn(ProcessCensus.prototype, "list").mockImplementation(async () => processes);
  const tmux = { getPanePid: vi.fn(async () => 10) };
  const store = new ContextUsageStore(db, { stateDir: root, codexHome: homes.daemon });
  const app = new Hono(); app.use("*", async (c, next) => {
    for (const [key, value] of Object.entries({ sessionRegistry: registry, tmuxAdapter: tmux, contextUsageStore: store, terminalBearerToken: "fixture-token" })) c.set(key as never, value as never);
    await next();
  }); app.route("/api/sessions", sessionAdminRoutes);
  const request = (route = "/generation-record?sinceBytes=0") => app.request(`/api/sessions/${sessionName}${route}`, { headers: { authorization: "Bearer fixture-token" } });
  const editLogs = (sql: string) => { const logs = new Database(join(paths[selection], "logs_2.sqlite")); try { logs.exec(sql); } finally { logs.close(); } };
  return { db, node, paths, selectedHome: paths[selection], request, editLogs, processes, census, tmux, registry, sessionName, store };
}

it.each(["account", "member", "rig", "daemon"] as const)("reads the %s home with existing precedence and qualifies the transcript to that same home", async selection => {
  const f = fixture(selection), response = await f.request(), body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.sessionId).toBe(A);
  expect(body.suffix).toContain(JSON.stringify({ marker: f.selectedHome }));
  for (const home of Object.values(f.paths)) if (home !== f.selectedHome) expect(body.suffix).not.toContain(home);
});

it.each(["old rows", "missing start", "no rows"] as const)("does not use the daemon home or the saved resume token when selected-home proof has %s", async condition => {
  const f = fixture();
  if (condition === "old rows") f.editLogs(`UPDATE logs SET ts=${start - 1}`);
  if (condition === "missing start") f.processes[1]!.startedAt = "";
  if (condition === "no rows") f.editLogs("DELETE FROM logs");
  const response = await f.request(), body = await response.json();
  expect(response.status).toBe(409); expect(body.error).toBe("record_identity_unverified"); expect(body.suffix).toBeUndefined();
});

it("does not accept two current threads under the bound pane", async () => {
  const f = fixture(); f.processes.push({ pid: 21, ppid: 10, command: "codex", startedAt });
  f.editLogs(`INSERT INTO logs (ts,ts_nanos,process_uuid,thread_id) VALUES (${start + 1},0,'pid:21:fixture','${B}')`);
  const response = await f.request(), body = await response.json();
  expect(response.status).toBe(409); expect(body.message).toContain("multiple codex threads"); expect(body.suffix).toBeUndefined();
});

it.each(["pane pid", "verified native pid", "occupant", "binding"] as const)("keeps the %s identity check", async changed => {
  const f = fixture();
  if (changed === "pane pid") f.tmux.getPanePid.mockResolvedValue(11);
  if (changed === "verified native pid") f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid=99 WHERE node_id=?").run(f.node.id);
  if (changed === "occupant" || changed === "binding") f.census.mockImplementation(async () => {
    if (changed === "occupant") f.registry.mintOccupantTenure(f.node.id, "handover", "successor-native-id");
    else f.registry.updateBinding(f.node.id, { tmuxSession: f.sessionName, tmuxPane: "%2" });
    return f.processes;
  });
  const response = await f.request(), body = await response.json();
  expect(response.status).toBe(409); expect(body.error).toBe("record_identity_unverified"); expect(body.suffix).toBeUndefined();
});

it("still verifies the opened record's native identity", async () => {
  const f = fixture(); writeFileSync(join(f.selectedHome, `${A}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: B } }) + "\n");
  const response = await f.request(), body = await response.json();
  expect(response.status).toBe(409); expect(body.error).toBe("record_identity_mismatch"); expect(body.suffix).toBeUndefined();
});

it("does not fall back to a copied state row when the selected home's retained CLI identity row is missing", async () => {
  const f = fixture(), state = new Database(join(f.selectedHome, "state_5.sqlite"));
  try { state.exec("DELETE FROM threads"); } finally { state.close(); }
  const response = await f.request(), body = await response.json();
  expect(response.status).toBe(409); expect(body.error).toBe("record_identity_unverified"); expect(body.suffix).toBeUndefined();
});

// A seat relaunched under a CODEX_HOME OpenRig wasn't told about (or a Codex sqlite_home of its own) logs to that home, and a
// resumed thread's rollout can stay in the old home's sessions. The verified process's open databases name its home.
function relaunchedElsewhere(f: ReturnType<typeof fixture>) {
  f.editLogs("DELETE FROM logs");
  const actual = mkdtempSync(join(homes.root, "actual-")), old = mkdtempSync(join(homes.root, "old-sessions-"));
  cleanup.push(() => { rmSync(actual, { recursive: true, force: true }); rmSync(old, { recursive: true, force: true }); });
  const logs = new Database(join(actual, "logs_2.sqlite"));
  logs.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)");
  logs.prepare("INSERT INTO logs (ts,ts_nanos,process_uuid,thread_id) VALUES (?,0,'pid:20:fixture',?)").run(start + 1, A);
  logs.close();
  const rollout = join(old, `${A}.jsonl`);
  writeFileSync(rollout, JSON.stringify({ type: "session_meta", payload: { id: A } }) + "\n" + JSON.stringify({ marker: old }) + "\n");
  const state = new Database(join(actual, "state_5.sqlite"));
  state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, rollout_path TEXT)");
  state.prepare("INSERT INTO threads VALUES (?,'cli',?)").run(A, rollout);
  state.close();
  return { actual, old };
}

it("follows the verified process's open Codex databases when its declared home has none of its rows, on both record routes", async () => {
  const f = fixture(), { actual, old } = relaunchedElsewhere(f);
  const asked = vi.spyOn(CodexThreadIdResolver.prototype, "openDatabaseHome").mockImplementation(async pid => pid === 20 ? actual : undefined);
  const response = await f.request(), body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.sessionId).toBe(A);
  expect(body.suffix).toContain(JSON.stringify({ marker: old }));
  expect(asked.mock.calls.map(([pid]) => pid)).toEqual([20]);
  const expected = await f.request(`/generation-record-expected?sinceBytes=0&expectedNodeId=${f.node.id}&expectedRuntime=codex&expectedNativeId=${A}`);
  const expectedBody = await expected.json();
  expect(expected.status, JSON.stringify(expectedBody)).toBe(200);
  expect(expectedBody.suffix).toContain(JSON.stringify({ marker: old }));
});

it("stays unverified on both record routes when the verified native process is replaced while its open databases are read", async () => {
  const f = fixture(), { actual } = relaunchedElsewhere(f);
  const original = f.processes[1]!;
  // The native PID ends and is reused during the OS read: a later census gives it a later start.
  vi.spyOn(CodexThreadIdResolver.prototype, "openDatabaseHome").mockImplementation(async pid => {
    if (pid !== 20) return undefined;
    f.processes[1] = { ...original, startedAt: "Sun Sep  6 23:59:59 2026" };
    return actual;
  });
  for (const [route, error] of [
    ["/generation-record?sinceBytes=0", "record_identity_unverified"],
    [`/generation-record-expected?sinceBytes=0&expectedNodeId=${f.node.id}&expectedRuntime=codex&expectedNativeId=${A}`, "expected_identity_unavailable"],
  ] as const) {
    f.processes[1] = original;
    const response = await f.request(route), body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(409);
    expect(body.error).toBe(error);
    expect(body.suffix).toBeUndefined();
  }
});

it.each(["no single database home", "an unreadable open-file list"] as const)("stays unverified when the OS gives %s", async condition => {
  const f = fixture(); relaunchedElsewhere(f);
  vi.spyOn(CodexThreadIdResolver.prototype, "openDatabaseHome").mockImplementation(async () => {
    if (condition === "an unreadable open-file list") throw new Error("lsof failed");
    return undefined;
  });
  const response = await f.request(), body = await response.json();
  expect(response.status).toBe(409); expect(body.error).toBe("record_identity_unverified"); expect(body.suffix).toBeUndefined();
});

// Adapted from fsafey's #3886 / #3879 route cases: compare recorded identities,
// retain intermediate launchers and re-read tenure/binding after the closing await.
it.each(["pane root", "native process", "legacy root"] as const)("plain generation record rejects positive recorded PID reuse: %s", async changed => {
  const f = fixture();
  f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid_started_at=?, observed_pane_pid_started_at=? WHERE node_id=?").run(startedAt, startedAt, f.node.id);
  if (changed === "legacy root") f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid=10, observed_pane_pid=NULL WHERE node_id=?").run(f.node.id);
  const at = changed === "native process" ? 1 : 0;
  f.processes[at] = { ...f.processes[at]!, startedAt: "Sun Sep  6 23:59:59 2026" };
  if (changed === "native process") f.editLogs(`UPDATE logs SET ts=${Math.floor(Date.parse(f.processes[at]!.startedAt) / 1000) + 1}`);
  const response = await f.request(), body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(409);
  expect(body.error).toBe("record_identity_unverified");
  expect(body.suffix).toBeUndefined();
});

it.each(["unknown recorded start", "unknown root start", "same-second verification"] as const)("plain generation record still serves with %s", async condition => {
  const f = fixture();
  if (condition === "unknown root start") f.processes[0] = { ...f.processes[0]!, startedAt: "" };
  if (condition === "same-second verification") {
    const now = new Date(Date.now() + 1_000); now.setMilliseconds(0);
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const two = (n: number) => String(n).padStart(2, "0");
    const exact = `${days[now.getDay()]} ${months[now.getMonth()]} ${String(now.getDate()).padStart(2, " ")} ${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())} ${now.getFullYear()}`;
    for (const row of f.processes) row.startedAt = exact;
    f.editLogs(`UPDATE logs SET ts=${Math.floor(now.getTime() / 1000) + 1}`);
    f.db.prepare("UPDATE seat_identity_verdicts SET observed_at=?, observed_pid_started_at=?, observed_pane_pid_started_at=? WHERE node_id=?")
      .run(now.toISOString(), exact, exact, f.node.id);
  }
  const response = await f.request(), body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.sessionId).toBe(A);
  expect(body.suffix).toContain(JSON.stringify({ marker: f.selectedHome }));
});

it("plain generation record catches a replaced intermediate launcher while the root and native PIDs survive", async () => {
  const f = fixture();
  f.processes[1] = { ...f.processes[1]!, ppid: 15 };
  const launcher = { pid: 15, ppid: 10, command: "node /opt/codex/bin/codex.js", startedAt };
  f.processes.push(launcher);
  const resolve = CodexThreadIdResolver.prototype.resolveWithHome;
  vi.spyOn(CodexThreadIdResolver.prototype, "resolveWithHome").mockImplementation(async function (this: CodexThreadIdResolver, ...args) {
    const found = await resolve.apply(this, args);
    f.processes[2] = { ...launcher, startedAt: "Sun Sep  6 23:59:59 2026" };
    return found;
  });
  const response = await f.request(), body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(409);
  expect(body.error).toBe("record_identity_unverified");
  expect(body.suffix).toBeUndefined();
});

it.each(["occupant", "binding"] as const)("plain generation record rereads %s after the closing pane await", async changed => {
  const f = fixture();
  f.tmux.getPanePid.mockResolvedValueOnce(10).mockImplementation(async () => {
    if (changed === "occupant") f.registry.mintOccupantTenure(f.node.id, "handover", "successor-native-id");
    else f.registry.updateBinding(f.node.id, { tmuxSession: f.sessionName, tmuxPane: "%2" });
    return 10;
  });
  const response = await f.request(), body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(409);
  expect(body.error).toBe("record_identity_unverified");
  expect(body.suffix).toBeUndefined();
});

it.each(["plain", "expected"] as const)("%s record ignores a codex-named tool child after the verified native thread resolves", async route => {
  const f = fixture();
  f.census.mockImplementation(async options => {
    if (options?.fresh && f.tmux.getPanePid.mock.calls.length >= 2) return [...f.processes, { pid: 30, ppid: 20, command: "codex exec tool", startedAt }];
    return f.processes;
  });
  const response = await f.request(route === "plain" ? undefined : `/generation-record-expected?sinceBytes=0&expectedNodeId=${f.node.id}&expectedRuntime=codex&expectedNativeId=${A}`), body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.sessionId).toBe(A);
});

// tailBytes (one read for a first open): the record's newest WHOLE lines in at most N bytes, with totalBytes and startBytes, the line
// start those lines begin at. One more option on the same record routes, never beside sinceBytes. A daemon without it ignores it and
// answers identity and size alone, which a caller tells by the missing startBytes.
it("tailBytes serves the newest whole lines with totalBytes and their line start, on both record routes", async () => {
  const f = fixture();
  const whole = await (await f.request("/generation-record?sinceBytes=0")).json() as { suffix: string; totalBytes: number };
  const bytes = Buffer.from(whole.suffix, "utf8"), total = whole.totalBytes, second = bytes.indexOf(0x0a) + 1;   // where line 2 starts
  expect(bytes.length).toBe(total);
  const ask = async (route: string) => { const r = await f.request(route); return { status: r.status, body: await r.json() as { suffix: string; totalBytes: number; startBytes: number; endBytes: number; truncated: boolean } }; };
  for (const [tail, start, why] of [[total - second, second, "exactly the last line"], [total - second + 5, second, "starts mid-line: from the next line start"],
    [10, total, "the newest line is longer than the window: no whole lines"], [total + 1000, 0, "more than the record holds: all of it"]] as const) {
    for (const route of [`/generation-record?tailBytes=${tail}`, `/generation-record-expected?tailBytes=${tail}&expectedNodeId=${f.node.id}&expectedRuntime=codex&expectedNativeId=${A}`]) {
      const { status, body } = await ask(route);
      expect(status, `${why}: ${route}`).toBe(200);
      expect([body.totalBytes, body.startBytes, body.endBytes, body.truncated], `${why}: ${route}`).toEqual([total, start, total, false]);   // the record ends on a line
      expect(body.suffix, `${why}: ${route}`).toBe(bytes.subarray(start).toString("utf8"));
    }
  }
});

// A native record is appended while it's read: its final entry can be unfinished at the sampled end, even inside a multibyte
// character. The tail serves whole lines only and says where they end (endBytes), so a reader that resumes there gets that entry whole.
it("tailBytes leaves an entry still being written for the next read, which gets it whole from endBytes", async () => {
  const f = fixture();
  const file = join(f.selectedHome, `${A}.jsonl`);
  const whole = Buffer.from(((await (await f.request("/generation-record?sinceBytes=0")).json()) as { suffix: string }).suffix, "utf8");
  const entry = Buffer.from(JSON.stringify({ marker: "caf\u00e9 au lait" }) + "\n", "utf8"), cut = entry.indexOf(0xc3) + 1;   // inside the é
  appendFileSync(file, entry.subarray(0, cut));
  const total = whole.length + cut;
  type Tail = { suffix: string; totalBytes: number; startBytes: number; endBytes: number; truncated: boolean };
  for (const route of [`/generation-record?tailBytes=4096`, `/generation-record-expected?tailBytes=4096&expectedNodeId=${f.node.id}&expectedRuntime=codex&expectedNativeId=${A}`]) {
    const body = await (await f.request(route)).json() as Tail;
    expect([body.totalBytes, body.startBytes, body.endBytes, body.truncated], route).toEqual([total, 0, whole.length, false]);
    expect(body.suffix, route).toBe(whole.toString("utf8"));
    expect(body.suffix, route).not.toContain("\ufffd");
  }
  // A window holding only the unfinished entry's start: no whole lines, and both offsets name where that entry starts.
  const only = await (await f.request(`/generation-record?tailBytes=${cut + 3}`)).json() as Tail;
  expect([only.suffix, only.startBytes, only.endBytes, only.totalBytes]).toEqual(["", whole.length, whole.length, total]);
  // A window wholly inside that unfinished entry has no line boundary to name: it answers as a daemon without tailBytes does (identity
  // and size, no suffix or offsets), so a reader falls back to its ordinary reads rather than reading on from inside the entry.
  const inside = await (await f.request(`/generation-record?tailBytes=${cut - 2}`)).json() as Partial<Tail>;
  expect([inside.totalBytes, inside.suffix, inside.startBytes, inside.endBytes]).toEqual([total, undefined, undefined, undefined]);
  // The write finishes; the read from endBytes gets the entry whole.
  appendFileSync(file, entry.subarray(cut));
  const next = await (await f.request(`/generation-record?sinceBytes=${whole.length}`)).json() as { suffix: string };
  expect(next.suffix).toBe(entry.toString("utf8"));
});

it("tailBytes is refused outside 1 to 8 MiB, and beside sinceBytes", async () => {
  const f = fixture();
  for (const [q, error] of [["tailBytes=0", "invalid_tail_bytes"], ["tailBytes=-5", "invalid_tail_bytes"], ["tailBytes=", "invalid_tail_bytes"], ["tailBytes=2.5", "invalid_tail_bytes"],
    ["tailBytes=x", "invalid_tail_bytes"], [`tailBytes=${8 * 1024 * 1024 + 1}`, "invalid_tail_bytes"], ["tailBytes=10&sinceBytes=0", "invalid_byte_range"]] as const) {
    const res = await f.request(`/generation-record?${q}`), body = await res.json() as { error: string; suffix?: string };
    expect(res.status, q).toBe(400); expect(body.error, q).toBe(error); expect(body.suffix, q).toBeUndefined();
  }
});

it("tailBytes still checks the record's identity first: a mismatch serves no bytes", async () => {
  const f = fixture();
  const res = await f.request(`/generation-record-expected?tailBytes=20&expectedNodeId=${f.node.id}&expectedRuntime=codex&expectedNativeId=${B}`);
  const body = await res.json() as { error: string; suffix?: string };
  expect(res.status).toBe(409); expect(body.suffix).toBeUndefined();
});
