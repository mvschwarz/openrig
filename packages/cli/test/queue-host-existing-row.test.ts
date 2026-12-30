// #2637 — `--host <id>` on the queue verbs that name an existing row: show, transitions, list, claim, update, block.
// The CLI calls the remote host's daemon directly, with that host's bearer, as `send --host` does; the selected
// daemon is asked only for its own host id. Real DaemonClients against two local HTTP servers (the selected
// daemon and the remote one), so the paths, the bearer and the sender header are the ones on the wire.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient } from "../src/client.js";
import { queueCommand, type QueueDeps } from "../src/commands/queue.js";

let localPort = 0;

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: localPort })),
    getDaemonUrl: vi.fn(() => `http://127.0.0.1:${localPort}`),
    // This instance's own host id, as the durable store would give it.
    resolveOriginSelfHostId: vi.fn(async () => "vm-a"),
  };
});

interface Seen { method: string; path: string; query?: string; headers: http.IncomingHttpHeaders; body: unknown }
type Answer = (req: Seen) => { status: number; data: unknown };

async function serve(answer: Answer): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      // The path without its query; the query (#3269: a by-id request's ?sender=) is kept beside it.
      const [path, query] = (req.url ?? "").split("?");
      const entry: Seen = { method: req.method ?? "", path: path ?? "", query: query ? `?${query}` : "", headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      seen.push(entry);
      const { status, data } = answer(entry);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

const ROW = { qitemId: "qitem-remote-1", state: "pending", body: "the remote row", sourceSession: "dev@fabrica@vm-a", destinationSession: "ops@devbox" };

describe("queue verbs on an existing row with --host (#2637)", () => {
  let local: Awaited<ReturnType<typeof serve>>;
  let remote: Awaited<ReturnType<typeof serve>>;
  let remoteAnswer: Answer;
  let remoteRow: Record<string, unknown>;
  let home: string;
  let out: string[];
  let err: string[];
  let hosts: Array<Record<string, unknown>>;

  const deps = (): QueueDeps => ({
    lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
    clientFactory: (url: string) => new DaemonClient(url),
    hostRegistryLoader: () => ({ ok: true, registry: { hosts } }) as ReturnType<NonNullable<QueueDeps["hostRegistryLoader"]>>,
  });
  const run = async (...args: string[]) => {
    process.exitCode = undefined;
    await queueCommand(deps()).parseAsync(["node", "queue", ...args]);
  };
  const remoteQueueCalls = () => remote.seen.filter((s) => s.path.startsWith("/api/queue"));
  const localQueueCalls = () => local.seen.filter((s) => s.path.startsWith("/api/queue"));

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "openrig-queue-host-"));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_URL", "");
    vi.stubEnv("OPENRIG_SESSION_NAME", "dev@fabrica");
    vi.stubEnv("DEVBOX_BEARER", "s3cret");
    local = await serve((req) => req.path === "/healthz"
      ? { status: 200, data: { healthy: true, selfHostId: "vm-a" } }
      : { status: 500, data: { error: "the selected daemon must not be asked for the row" } });
    localPort = Number(new URL(local.url).port);
    remoteRow = { ...ROW };
    const remoteTransitions: Array<{ transitionId: number; state: string; transitionNote: string | null }> = [
      { transitionId: 1, state: "pending", transitionNote: null },
    ];
    remoteAnswer = (req) => {
      if (req.path === "/healthz") return { status: 200, data: { healthy: true, selfHostId: "devbox-id" } };
      if (req.path.endsWith("/transitions")) return { status: 200, data: remoteTransitions };
      if (req.path.startsWith("/api/queue/list")) return { status: 200, data: [ROW] };
      if (req.method === "POST" && req.path.endsWith("/update")) {
        remoteRow = { ...remoteRow, ...(req.body as Record<string, unknown>) };
        const transitionNote = (req.body as { transitionNote?: unknown }).transitionNote;
        if (typeof transitionNote === "string") {
          remoteTransitions.push({ transitionId: remoteTransitions.length + 1, state: String(remoteRow.state), transitionNote });
        }
      }
      return { status: 200, data: remoteRow };
    };
    remote = await serve((req) => remoteAnswer(req));
    hosts = [
      { id: "devbox", transport: "http", url: remote.url, bearer_env: "DEVBOX_BEARER" },
      { id: "mac", transport: "ssh", target: "bruno@mac" },
      { id: "nobearer", transport: "http", url: remote.url, bearer_env: "UNSET_BEARER_VAR" },
    ];
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.join(" ")); });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    await local.close();
    await remote.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("show --host reads the row from the remote daemon with its bearer, and its full command keeps --host", async () => {
    remoteRow.body = "x".repeat(4096);
    await run("show", "qitem-remote-1", "--host", "devbox", "--json");
    const [call] = remoteQueueCalls();
    expect(call).toMatchObject({ method: "GET", path: "/api/queue/qitem-remote-1" });
    // #3269: the remote names this sender's own item when it keeps it under another id.
    expect(call!.query).toBe("?sender=vm-a");
    expect(call!.headers.authorization).toBe("Bearer s3cret");
    expect(localQueueCalls()).toEqual([]);
    const shown = JSON.parse(out.join("\n"));
    expect(shown.qitemId).toBe("qitem-remote-1");
    expect(shown.body).toContain("rig queue show 'qitem-remote-1' --host 'devbox' --full]");
    expect(shown.readView.fullCommand).toBe("rig queue show 'qitem-remote-1' --host 'devbox' --full --json");
    expect(process.exitCode).toBeUndefined();
  });

  it.each([[[]], [["--full"]]])("show --host gives a command for the same remote notes with flags %j", async (flags) => {
    const notes = {
      count: 1,
      latest: { actorSession: "sender@foo", ts: "2026-11-19T12:59:00.000Z", excerpt: "extra context" },
      transitionsCommand: "rig queue transitions 'qitem-remote-1' --full",
    };
    remoteRow = { ...remoteRow, state: "in-progress", notesSinceClaim: notes };
    await run("show", "qitem-remote-1", "--host", "devbox", "--json", ...flags);
    expect(JSON.parse(out.join("\n")).notesSinceClaim).toEqual({
      ...notes,
      transitionsCommand: "rig queue transitions 'qitem-remote-1' --host 'devbox' --full",
    });
  });

  // Maintainer review 7338519382 (optional): transitions --host names this sender, so it reads this sender's own item;
  // when that item is another row there, the shown row's notes give no command for its history.
  it.each([
    ["moved", { senderLocalQitemId: "qitem-moved-1" }],
    ["ambiguous", { senderLocalQitemIds: ["qitem-remote-1", "qitem-moved-1"] }],
  ])("show --host gives no transitions command when this sender's item under the id is another row (%s)", async (_label, sender) => {
    const notes = {
      count: 1,
      latest: { actorSession: "sender@foo", ts: "2026-11-19T12:59:00.000Z", excerpt: "extra context" },
      transitionsCommand: "rig queue transitions 'qitem-remote-1' --full",
    };
    remoteRow = { ...remoteRow, state: "in-progress", notesSinceClaim: notes, ...sender };
    await run("show", "qitem-remote-1", "--host", "devbox", "--json", "--full");
    expect(JSON.parse(out.join("\n")).notesSinceClaim).toEqual({ count: notes.count, latest: notes.latest });
  });

  it("r1 remote alias keeps the resolved local id in its notes command", async () => {
    remoteRow = { ...remoteRow, qitemId: "qitem-alias-local", hubQitemId: "hub-alias", state: "in-progress",
      notesSinceClaim: { count: 1, transitionsCommand: "rig queue transitions qitem-alias-local --full" } };
    await run("show", "hub-alias", "--host", "devbox", "--json", "--full");
    const shown = JSON.parse(out.join("\\n"));
    expect(shown).toMatchObject({ qitemId: "qitem-alias-local", hubQitemId: "hub-alias" });
    expect(shown.notesSinceClaim.transitionsCommand)
      .toBe("rig queue transitions 'qitem-alias-local' --host 'devbox' --full");
  });

  it("transitions --host reads the remote log", async () => {
    await run("transitions", "qitem-remote-1", "--host", "devbox", "--json", "--full");
    expect(remoteQueueCalls().map((c) => c.path)).toEqual(["/api/queue/qitem-remote-1/transitions"]);
    expect(JSON.parse(out.join("\n"))).toEqual([{ transitionId: 1, state: "pending", transitionNote: null }]);
  });

  it("list --host lists the remote rows, its filters kept and no rig derived from this host's seat", async () => {
    await run("list", "--host", "devbox", "--state", "pending", "--json");
    const [call] = remoteQueueCalls();
    const query = new URL(call!.path + (call!.query ?? ""), "http://x").searchParams;
    expect(query.get("state")).toBe("pending");
    expect(query.has("rig")).toBe(false);
    expect(query.has("as")).toBe(false);
    expect(JSON.parse(out.join("\n"))).toEqual([ROW]);
  });

  it("list --host sends the time filter to the remote daemon and validates the returned row", async () => {
    const rows = [{ ...ROW, tsUpdated: "2026-12-01T05:00:00.001Z" }];
    remoteAnswer = () => ({ status: 200, data: rows });
    const args = ["list", "--host", "devbox", "--destination", "ops@devbox", "--full", "--json"];
    await run(...args, "--updated-since", "2026-12-01T05:00:00Z");
    const call = remoteQueueCalls().find(({ method, path }) => method === "GET" && path === "/api/queue/list");
    expect(call).toBeDefined();
    const query = new URLSearchParams(call?.query);
    expect(query.get("updatedSince")).toBe("2026-12-01T05:00:00.000Z");
    expect(query.get("destinationSession")).toBe("ops@devbox");
    expect(query.has("compact")).toBe(false);
    expect(localQueueCalls()).toEqual([]);
    expect(JSON.parse(out.join("\n"))).toEqual(rows);

    out.length = 0;
    await run(...args, "--updated-since", "2026-12-01T05:00:00.002Z");
    expect(JSON.parse(out.join("\n"))).toMatchObject({ error: "filter_unsupported" });
    expect(process.exitCode).toBe(1);
  });

  it.each(["--mine", "--owned"])("list --host %s is refused before any request: it names this host's seat", async (scope) => {
    await run("list", "--host", "devbox", scope, "--json");
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out.join("\n")).error).toBe("host_scope_unsupported");
    expect(remote.seen).toEqual([]);
  });

  it("update --host writes on the remote daemon, the actor stamped with this host's id", async () => {
    await run("update", "qitem-remote-1", "--host", "devbox", "--state", "done", "--closure-reason", "no-follow-on", "--note", "settled from vm-a", "--json");
    const call = remoteQueueCalls().find((entry) => entry.method === "POST");
    expect(call).toMatchObject({ method: "POST", path: "/api/queue/qitem-remote-1/update" });
    expect(call!.headers["x-openrig-session"]).toBe("dev@fabrica@vm-a");
    expect(call!.headers.authorization).toBe("Bearer s3cret");
    expect(call!.body).toMatchObject({ state: "done", closureReason: "no-follow-on", transitionNote: "settled from vm-a" });
    expect(localQueueCalls()).toEqual([]);
  });

  // #4503: the receipt's note history command is the remote daemon's, so it must name the host as show --host does.
  it("update --host prints the transitions command for the remote row with its --host (#4503)", async () => {
    const notes = {
      count: 1,
      latest: { actorSession: "sender@foo", ts: "2026-11-19T12:59:00.000Z", excerpt: "extra context" },
      transitionsCommand: "rig queue transitions 'qitem-remote-1' --full",
    };
    remoteRow = { ...remoteRow, state: "in-progress", notesSinceClaim: notes };
    await run("update", "qitem-remote-1", "--host", "devbox", "--state", "done", "--closure-reason", "no-follow-on", "--json");
    expect(JSON.parse(out.join("\n")).notesSinceClaim).toEqual({
      ...notes,
      transitionsCommand: "rig queue transitions 'qitem-remote-1' --host 'devbox' --full",
    });
  });

  // CodeRabbit (PR #4533): the read-back of a write sent with ?sender= reads the row with the same sender, so a row that is
  // this sender's item under another id there is named, and the command for that row's history is left out.
  it("update --host reads the row back with its sender: a row that is this sender's item elsewhere gets no transitions command (#4503)", async () => {
    const answer = remoteAnswer;
    const notes = {
      count: 1,
      latest: { actorSession: "sender@foo", ts: "2026-11-19T12:59:00.000Z", excerpt: "extra context" },
      transitionsCommand: "rig queue transitions 'qitem-remote-1' --full",
    };
    remoteRow = { ...remoteRow, state: "in-progress", notesSinceClaim: notes };
    remoteAnswer = (req) => req.method === "GET" && req.path === "/api/queue/qitem-remote-1" && req.query === "?sender=vm-a"
      ? { status: 200, data: { ...remoteRow, senderLocalQitemId: "qitem-moved-1" } }
      : answer(req);
    await run("update", "qitem-remote-1", "--host", "devbox", "--state", "done", "--closure-reason", "no-follow-on", "--json");
    expect(remoteQueueCalls().filter((c) => c.method === "GET" && c.path === "/api/queue/qitem-remote-1").map((c) => c.query))
      .toEqual(["?sender=vm-a"]);
    const printed = JSON.parse(out.join("\n"));
    expect(printed.senderLocalQitemId).toBe("qitem-moved-1");
    expect(printed.notesSinceClaim).toEqual({ count: notes.count, latest: notes.latest });
  });

  // Maintainer review 7331158220, item 4: the remote writes this sender's own item, kept there under another id, and
  // answers with it; the CLI reads back and prints that row, and says which id was used.
  it("update --host on an id the remote keeps this sender's item under another id: that item is written and named", async () => {
    const answer = remoteAnswer;
    let moved: Record<string, unknown> = { ...ROW, qitemId: "qitem-moved-1" };
    const movedTransitions: Array<Record<string, unknown>> = [{ transitionId: 7, qitemId: "qitem-moved-1", state: "pending", transitionNote: null }];
    remoteAnswer = (req) => {
      if (req.method === "GET" && req.path === "/api/queue/qitem-remote-1/transitions" && req.query === "?sender=vm-a") return { status: 200, data: movedTransitions };
      if (req.method === "GET" && req.path === "/api/queue/qitem-moved-1/transitions") return { status: 200, data: movedTransitions };
      if (req.method === "GET" && req.path === "/api/queue/qitem-moved-1") return { status: 200, data: moved };
      if (req.method === "POST" && req.path.endsWith("/update") && req.query === "?sender=vm-a") {
        const body = req.body as Record<string, unknown>;
        moved = { ...moved, ...body };
        if (typeof body.transitionNote === "string") {
          movedTransitions.push({ transitionId: 8, qitemId: "qitem-moved-1", state: String(moved.state), transitionNote: body.transitionNote, actorSession: "dev@fabrica@vm-a" });
        }
        return { status: 200, data: { ...moved, senderQitemId: "qitem-remote-1", advisories: [{ code: "qitem_id_reassigned", localQitemId: "qitem-moved-1",
          message: "vm-a's item qitem-remote-1 is qitem-moved-1 on this host; the write went to qitem-moved-1. qitem-remote-1 here is other work." }] } };
      }
      return answer(req);
    };
    await run("update", "qitem-remote-1", "--host", "devbox", "--state", "done", "--closure-reason", "no-follow-on", "--note", "settled", "--json");
    expect(process.exitCode).not.toBe(1);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ qitemId: "qitem-moved-1", senderQitemId: "qitem-remote-1", state: "done" });
    expect(err.join("\n")).toContain("Note: vm-a's item qitem-remote-1 is qitem-moved-1 on this host");
    expect(remoteRow.state).not.toBe("done");
    // The note's cursor was read from the item the write reached.
    expect(remoteQueueCalls().filter((c) => c.method === "GET" && c.path.endsWith("/transitions")).map((c) => `${c.path}${c.query}`))
      .toEqual(["/api/queue/qitem-remote-1/transitions?sender=vm-a", "/api/queue/qitem-moved-1/transitions"]);
  });

  it("block --host whose answer names another row, not shown to be this sender's item, isn't confirmed", async () => {
    const answer = remoteAnswer;
    remoteAnswer = (req) => req.method === "POST" && req.path.endsWith("/update")
      ? { status: 200, data: { ...ROW, qitemId: "qitem-unrelated", state: "blocked" } }
      : answer(req);
    await run("block", "qitem-remote-1", "--host", "devbox", "--on", "external:ci", "--json");
    expect(process.exitCode).toBe(1);
    expect(out.join("\n")).not.toContain("qitem-unrelated\"");
    expect(err.join("\n")).toContain("queue_update_readback_failed");
  });

  it("transitions --host names its sender, so the remote reads the item update --host would reach", async () => {
    await run("transitions", "qitem-remote-1", "--host", "devbox", "--json");
    const call = remoteQueueCalls().find((entry) => entry.path.endsWith("/transitions"));
    expect(call).toMatchObject({ method: "GET", path: "/api/queue/qitem-remote-1/transitions", query: "?sender=vm-a" });
  });

  it("block --host names the item it reached when this sender's item is under another id there", async () => {
    const answer = remoteAnswer;
    remoteAnswer = (req) => req.method === "POST" && req.path.endsWith("/update") && req.query === "?sender=vm-a"
      ? { status: 200, data: { ...ROW, qitemId: "qitem-moved-2", state: "blocked", senderQitemId: "qitem-remote-1",
        advisories: [{ code: "qitem_id_reassigned", localQitemId: "qitem-moved-2", message: "the write went to qitem-moved-2." }] } }
      : answer(req);
    await run("block", "qitem-remote-1", "--host", "devbox", "--on", "external:ci", "--json");
    expect(JSON.parse(out.join("\n"))).toMatchObject({ qitemId: "qitem-moved-2", state: "blocked" });
    expect(err.join("\n")).toContain("Note: the write went to qitem-moved-2.");
  });

  // Maintainer review 7331158220, item 2: a host id that can't be read (a busy daemon's status read failing or timing
  // out) is treated as a missing one, and the remote decides on the items it has.
  it("update --host when this CLI can't read the selected daemon's host id: sent with senderUnknown, and the row is written", async () => {
    local.close();
    local = await serve((req) => req.path === "/healthz"
      ? { status: 503, data: { error: "busy" } }
      : { status: 500, data: { error: "the selected daemon must not be asked for the row" } });
    localPort = Number(new URL(local.url).port);
    await run("update", "qitem-remote-1", "--host", "devbox", "--state", "done", "--closure-reason", "no-follow-on", "--json");
    expect(process.exitCode).not.toBe(1);
    const call = remoteQueueCalls().find((entry) => entry.method === "POST");
    expect(call).toMatchObject({ path: "/api/queue/qitem-remote-1/update", query: "?senderUnknown=1" });
    expect(remoteRow.state).toBe("done");
  });

  it("update --host whose host id can't be read, on an id other items arrived under: the row is written and the others are named", async () => {
    local.close();
    local = await serve((req) => req.path === "/healthz"
      ? { status: 503, data: { error: "busy" } }
      : { status: 500, data: { error: "the selected daemon must not be asked for the row" } });
    localPort = Number(new URL(local.url).port);
    const answer = remoteAnswer;
    remoteAnswer = (req) => {
      const res = answer(req);
      return req.method === "POST" && req.path.endsWith("/update") && req.query === "?senderUnknown=1"
        ? { status: 200, data: { ...(res.data as Record<string, unknown>), advisories: [{ code: "other_items_under_id", localQitemIds: ["qitem-other-1"],
          message: "Other items sent with qitem-remote-1 are here as qitem-other-1; this write went to the row qitem-remote-1." }] } }
        : res;
    };
    await run("update", "qitem-remote-1", "--host", "devbox", "--state", "done", "--closure-reason", "no-follow-on", "--json");
    expect(process.exitCode).not.toBe(1);
    expect(remoteRow.state).toBe("done");
    expect(err.join("\n")).toContain("Note: Other items sent with qitem-remote-1 are here as qitem-other-1");
  });

  it("update --host from a daemon that reports no host id says so to the remote", async () => {
    local.close();
    local = await serve((req) => req.path === "/healthz"
      ? { status: 200, data: { healthy: true } }
      : { status: 500, data: { error: "the selected daemon must not be asked for the row" } });
    localPort = Number(new URL(local.url).port);
    await run("update", "qitem-remote-1", "--host", "devbox", "--state", "done", "--closure-reason", "no-follow-on", "--json");
    const call = remoteQueueCalls().find((entry) => entry.method === "POST");
    expect(call).toMatchObject({ path: "/api/queue/qitem-remote-1/update", query: "?senderUnknown=1" });
  });

  it("block --host parks the remote row through the remote update route", async () => {
    await run("block", "qitem-remote-1", "--host", "devbox", "--on", "external:ci", "--wake-after", "30m", "--json");
    const [call] = remoteQueueCalls();
    expect(call).toMatchObject({ method: "POST", path: "/api/queue/qitem-remote-1/update" });
    expect(call!.body).toMatchObject({ state: "blocked", blockedOn: "external:ci", wakeAfterSeconds: 1800 });
    expect(call!.headers["x-openrig-session"]).toBe("dev@fabrica@vm-a");
  });

  it("claim takes no --host: a row is claimed by its destination seat, on the host that holds it", async () => {
    await run("claim", "qitem-remote-1", "--host", "devbox", "--json").catch(() => undefined);
    expect(remote.seen).toEqual([]);
    expect(localQueueCalls()).toEqual([]);
  });

  it("a --host naming the selected daemon's own host id stays local", async () => {
    local.close();
    local = await serve((req) => req.path === "/healthz"
      ? { status: 200, data: { selfHostId: "vm-a" } }
      : { status: 200, data: { ...ROW, qitemId: "qitem-local-1" } });
    localPort = Number(new URL(local.url).port);
    await run("show", "qitem-local-1", "--host", "vm-a", "--json");
    expect(localQueueCalls().map((c) => c.path)).toEqual(["/api/queue/qitem-local-1"]);
    expect(remote.seen).toEqual([]);
    expect(JSON.parse(out.join("\n")).readView.fullCommand).toBe("rig queue show 'qitem-local-1' --full --json");
  });

  it("list --host naming the selected daemon's own id is a local list: the seat's rig and --mine apply", async () => {
    local.close();
    local = await serve((req) => req.path === "/healthz" ? { status: 200, data: { selfHostId: "vm-a" } } : { status: 200, data: [] });
    localPort = Number(new URL(local.url).port);
    await run("list", "--host", "vm-a", "--json");
    await run("list", "--host", "vm-a", "--mine", "--json");
    expect(process.exitCode).toBeUndefined();
    const [plain, mine] = localQueueCalls().map((c) => new URL(c.path + (c.query ?? ""), "http://x").searchParams);
    expect(plain!.get("rig")).toBe("fabrica");
    expect(mine!.get("as")).toBe("dev@fabrica");
    expect(remote.seen).toEqual([]);
  });

  it.each([
    ["mac", "host_not_http"],
    ["nobearer", "host_bearer_unavailable"],
  ])("--host %s fails with %s and sends no queue request; only this daemon's own id is asked first", async (host, code) => {
    await run("update", "qitem-remote-1", "--host", host, "--state", "done", "--json");
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out.join("\n")).error).toBe(code);
    expect(remote.seen).toEqual([]);
    expect(local.seen.map((s) => s.path)).toEqual(["/healthz"]);
  });

  // The learned bindings: a self-id names a registry entry only through a binding the queue forwarder would use.
  const bind = (binding: Record<string, unknown>) => writeFileSync(join(home, "host-bindings.json"),
    JSON.stringify({ version: 1, bindings: { devbox: { hostId: "devbox-self-id", firstObservedAt: "2026-11-01T00:00:00Z", lastObservedAt: "2026-11-07T00:00:00Z", ...binding } } }));

  it("a self-id learned at the entry's current URL routes to that entry", async () => {
    bind({ observedUrl: remote.url });
    await run("update", "qitem-remote-1", "--host", "devbox-self-id", "--state", "done", "--json");
    expect(remoteQueueCalls().map((c) => c.path)).toEqual(["/api/queue/qitem-remote-1/update", "/api/queue/qitem-remote-1"]);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    ["the entry's URL changed since it was learned", { observedUrl: "http://127.0.0.1:1" }, "but the entry now points at"],
    ["it has no observed URL", {}, "learned before its URL was recorded"],
    ["it records a conflict", { observedUrl: "PLACEHOLDER", conflict: { hostId: "other-id", observedAt: "2026-11-07T01:00:00Z" } }, "recorded conflict"],
  ])("a self-id whose binding isn't eligible (%s) is not routed, and says why", async (_why, binding, reason) => {
    bind(binding.observedUrl === "PLACEHOLDER" ? { ...binding, observedUrl: remote.url } : binding);
    await run("update", "qitem-remote-1", "--host", "devbox-self-id", "--state", "done", "--json");
    expect(process.exitCode).toBe(1);
    const body = JSON.parse(out.join("\n"));
    expect(body.error).toBe("unknown_host");
    expect(body.message).toContain(reason);
    expect(body.message).toContain("--host devbox");
    expect(remoteQueueCalls()).toEqual([]);
  });

  it("a direct write's receipt keeps the host it used when this daemon's later health read fails", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "1");
    let probes = 0;
    local.close();
    local = await serve((req) => req.path === "/healthz"
      ? (++probes === 1 ? { status: 200, data: { selfHostId: "vm-a" } } : { status: 500, data: { error: "busy" } })
      : { status: 500, data: { error: "the selected daemon must not be asked for the row" } });
    localPort = Number(new URL(local.url).port);
    await run("update", "qitem-remote-1", "--host", "devbox", "--state", "in-progress", "--json");
    const receipt = JSON.parse(out.join("\n"));
    expect(receipt.host).toBe("devbox");
    expect(receipt.hostUnconfirmed).toBeUndefined();
    expect(receipt.receipt.fullCommand).toBe("rig queue show 'qitem-remote-1' --host 'devbox' --full --json");
  });

  it("an unknown --host fails with unknown_host; only the selected daemon's own id is asked, to keep its own id local", async () => {
    await run("update", "qitem-remote-1", "--host", "nowhere", "--state", "done", "--json");
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out.join("\n")).error).toBe("unknown_host");
    expect(remote.seen).toEqual([]);
    expect(local.seen.map((s) => s.path)).toEqual(["/healthz"]);
  });

  it("a registry entry with no bearer configured is an anonymous host: called with no Authorization header", async () => {
    hosts.push({ id: "open", transport: "http", url: remote.url });
    await run("show", "qitem-remote-1", "--host", "open", "--json");
    const [call] = remoteQueueCalls();
    expect(call!.path).toBe("/api/queue/qitem-remote-1");
    expect(call!.headers.authorization).toBeUndefined();
  });

  it("a remote write's compact receipt names the host and a full read that reaches it", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "1");
    const { compactOutputEnabled } = await import("../src/queue-receipt.js");
    expect(compactOutputEnabled()).toBe(true);
    // The remote daemon's own id equals the alias: the receipt must still call the row remote.
    remoteAnswer = (req) => req.path === "/healthz"
      ? { status: 200, data: { selfHostId: "devbox" } }
      : { status: 200, data: { ...ROW, state: "in-progress" } };
    await run("update", "qitem-remote-1", "--host", "devbox", "--state", "in-progress", "--json");
    const receipt = JSON.parse(out.join("\n"));
    expect(receipt.host).toBe("devbox");
    expect(receipt.receipt.fullCommand).toBe("rig queue show 'qitem-remote-1' --host 'devbox' --full --json");
  });

  // The owner's daemon computes a note's advice with commands that run there. Written with --host, the writer runs its
  // next command here, so both commands carry the same --host, in the JSON and in the compact text receipt.
  const advice = (to: string) => `Recorded on qitem-remote-1's history. This note does not wake ops@devbox. If they need it now, `
    + `send them a message or create a queue item addressed to them: rig send ops@devbox "<message>"${to}, or rig queue create `
    + `--destination ops@devbox${to} --summary "<what they need>" --body-file <file>.`;
  /** The remote answers a note with that advice, and records the note under the sender it was sent as, which is how the
   *  CLI proves the note landed. */
  const remoteAdvisesNotes = () => {
    const transitions: Array<Record<string, unknown>> = [{ transitionId: 1, state: "pending", transitionNote: null, actorSession: "ops@devbox" }];
    remoteAnswer = (req) => {
      if (req.path === "/healthz") return { status: 200, data: { healthy: true, selfHostId: "devbox-id" } };
      if (req.path.endsWith("/transitions")) return { status: 200, data: transitions };
      if (req.method === "POST" && req.path.endsWith("/update")) {
        transitions.push({ transitionId: transitions.length + 1, state: "pending",
          transitionNote: (req.body as { transitionNote: string }).transitionNote, actorSession: String(req.headers["x-openrig-session"]) });
        return { status: 200, data: { ...ROW, advisories: [
          { code: "note_without_wake", qitemId: "qitem-remote-1", owner: "ops@devbox", message: advice("") }] } };
      }
      return { status: 200, data: ROW };
    };
  };

  it("a --host note's advice names the registry entry when the note was written with a learned self-id", async () => {
    // rig send --host reads the registry alone, so the commands name the entry the self-id resolved to.
    bind({ observedUrl: remote.url });
    remoteAdvisesNotes();
    await run("update", "qitem-remote-1", "--host", "devbox-self-id", "--note", "the answer you asked for", "--json");
    expect(err).toEqual([]);
    expect(JSON.parse(out.join("\n")).advisories).toEqual([
      { code: "note_without_wake", qitemId: "qitem-remote-1", owner: "ops@devbox", host: "devbox", message: advice(" --host devbox") }]);
  });

  it("a --host note's advice names commands that reach the owner from this host", async () => {
    remoteAdvisesNotes();
    await run("update", "qitem-remote-1", "--host", "devbox", "--note", "the answer you asked for", "--json");
    expect(err).toEqual([]);
    expect(JSON.parse(out.join("\n")).advisories).toEqual([
      { code: "note_without_wake", qitemId: "qitem-remote-1", owner: "ops@devbox", host: "devbox", message: advice(" --host devbox") }]);
    out.length = 0;
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "1");
    await run("update", "qitem-remote-1", "--host", "devbox", "--note", "one more detail");
    expect(err).toEqual([]);
    expect(out.join("\n")).toContain(`  advisory: ${advice(" --host devbox")}`);
    expect(process.exitCode).toBeUndefined();
  });

  it("a closed --host note names the history host and closer contact route, leaving the foreign successor unverified", async () => {
    const successor = "qitem-next@third-host";
    const message = `Closed by ops@devbox. Recorded successor: ${successor} (not checked for reachability or current ownership).`;
    const advisory = { code: "note_without_wake", qitemId: "qitem-remote-1", closedState: "done", closedBy: "ops@devbox", successor, message };
    const transitions: Array<Record<string, unknown>> = [{ transitionId: 1, state: "done", closureReason: "no-follow-on", actorSession: "ops@devbox" }];
    remoteAnswer = (req) => {
      if (req.path === "/healthz") return { status: 200, data: { healthy: true, selfHostId: "devbox-id" } };
      if (req.path.endsWith("/transitions")) return { status: 200, data: transitions };
      if (req.method === "POST" && req.path.endsWith("/update")) {
        transitions.push({ transitionId: transitions.length + 1, state: "done",
          transitionNote: (req.body as { transitionNote: string }).transitionNote, actorSession: String(req.headers["x-openrig-session"]) });
        return { status: 200, data: { ...ROW, state: "done", advisories: [advisory] } };
      }
      return { status: 200, data: { ...ROW, state: "done" } };
    };
    await run("update", "qitem-remote-1", "--host", "devbox", "--note", "late finding", "--json");
    expect(err).toEqual([]);
    const advice = JSON.parse(out.join("\n")).advisories[0];
    expect(advice).toMatchObject({ ...advisory, host: "devbox", message: expect.any(String) });
    expect(advice.message).toContain("history is on host devbox");
    expect(advice.message).toContain('rig send ops@devbox "<message>" --host devbox');
    expect(advice.message).toContain("rig queue create --destination ops@devbox --host devbox");
    expect(advice.message).toContain(`Recorded successor: ${successor} (not checked for reachability or current ownership)`);
    expect(advice.message).not.toContain(`${successor} --host devbox`);
    out.length = 0;
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "1");
    await run("update", "qitem-remote-1", "--host", "devbox", "--note", "one more late detail");
    expect(out.join("\n")).toContain(advice.message);
    expect(process.exitCode).toBeUndefined();
  });

  it("closed --host advice preserves a closer's explicit location and keeps an unknown closer unknown", async () => {
    const { noteAdvisoriesForHost } = await import("../src/queue-receipt.js");
    const qualified = { code: "note_without_wake", closedState: "done", closedBy: "ops@rig@origin", message: "Recorded close." };
    const unknown = { code: "note_without_wake", closedState: "done", closedBy: null, message: "Closing actor and time are unknown." };
    const row = { advisories: [qualified, unknown] };
    expect(noteAdvisoriesForHost(row, undefined)).toBe(row);
    const remote = noteAdvisoriesForHost(row, "devbox");
    for (const advice of remote.advisories) {
      expect(advice).toMatchObject({ host: "devbox" });
      expect(advice.message).toContain("history is on host devbox");
      expect(advice.message).not.toContain("rig send ops@rig@origin");
    }
    expect(remote.advisories[0]?.closedBy).toBe("ops@rig@origin");
    expect(remote.advisories[1]?.closedBy).toBeNull();
  });

  it("only a --host write's note advice changes; wording this CLI doesn't know gains one sentence", async () => {
    const { noteAdvisoriesForHost } = await import("../src/queue-receipt.js");
    const park = { code: "park_without_wake", qitemId: "qitem-remote-1", message: "No wake is set for this park." };
    const note = { code: "note_without_wake", qitemId: "qitem-remote-1", owner: "ops@devbox", message: "This note does not wake ops@devbox." };
    const row = { qitemId: "qitem-remote-1", advisories: [park, note] };
    expect(noteAdvisoriesForHost(row, undefined)).toBe(row);
    expect(noteAdvisoriesForHost(row, "devbox")).toEqual({ qitemId: "qitem-remote-1", advisories: [park,
      { ...note, host: "devbox", message: "This note does not wake ops@devbox. ops@devbox is on host devbox: add --host devbox to reach them from here." }] });
  });

  it("without --host every verb asks the selected daemon, as before", async () => {
    local.close();
    local = await serve((req) => req.path === "/healthz"
      ? { status: 200, data: { selfHostId: "vm-a" } }
      : { status: 200, data: req.path.startsWith("/api/queue/list") ? [] : { ...ROW, state: "done" } });
    localPort = Number(new URL(local.url).port);
    await run("show", "qitem-remote-1", "--json");
    await run("list", "--json");
    await run("update", "qitem-remote-1", "--state", "done", "--json");
    expect(remote.seen).toEqual([]);
    expect(localQueueCalls().map((c) => c.path.split("?")[0])).toEqual([
      "/api/queue/qitem-remote-1", "/api/queue/list", "/api/queue/qitem-remote-1/update", "/api/queue/qitem-remote-1",
    ]);
    // The local list still derives the rig from the seat, and no sender is stamped with a host id.
    expect(new URL(localQueueCalls()[1]!.path + (localQueueCalls()[1]!.query ?? ""), "http://x").searchParams.get("rig")).toBe("fabrica");
    expect(localQueueCalls()[2]!.headers["x-openrig-session"]).toBe("dev@fabrica");
  });
});
