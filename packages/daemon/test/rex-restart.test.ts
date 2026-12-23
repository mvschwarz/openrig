import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TMUX_EXEC_TIMEOUT_MS } from "../src/adapters/tmux-exec.js";
import { RexAdapter, REX_REUSE_BUDGET_MS } from "../src/domain/terminal/rex-adapter.js";
import type { RexLayoutNode } from "../src/domain/terminal/rex-layout.js";
import { rexTileDir, rexTileScript, rexTrustRule, writeRexTileFile } from "../src/domain/terminal/rex-tile-files.js";
import { createRexCliTransport, RexRunError, type RexRun, type RexTransport } from "../src/domain/terminal/rex-transport.js";
import type { ComposedPane, ComposedView } from "../src/domain/terminal/terminal-provider.js";
import { tileAttachArgv } from "../src/domain/terminal/tile-attach.js";

const RECORDS = "com.superlogical.terminal.program_resume_records";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(path.join(tmpdir(), "rex-tiles-")); dirs.push(dir); return dir; };

/** The composer's real attach program for a local seat: writable tiles attach as tmux clients, read-only ones mirror. */
const attachArgv = (seat: string, readOnly = false) => tileAttachArgv("/usr/bin/tmux", ["-L", "openrig"], seat, readOnly);
const pane = (seat: string, readOnly = false): ComposedPane => ({
  seat, label: seat, readOnly, attachArgv: attachArgv(seat, readOnly), paneCommand: attachArgv(seat, readOnly).join(" "),
});
const viewOf = (panes: ComposedPane[], extra: Partial<ComposedView> = {}): ComposedView =>
  ({ id: "rig:acme", opened: panes, absent: [], degraded: [], pages: [panes], localTmuxServer: ["-L", "openrig"], ...extra });

interface Session { id: string; label: string; blocks: Array<{ id: string; records?: unknown[] }> }

/** A Rex server holding `sessions`; a new session's tiles report the records `newRecords` gives them. */
function fakeRex(sessions: Session[], newRecords: (command: string[]) => unknown[] = () => []) {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const transport: RexTransport = {
    async probe() { return { alive: true, version: "1", instanceId: "inst-1" }; },
    async request(method, raw) {
      const params = raw as Record<string, unknown>;
      requests.push({ method, params });
      const session = sessions.find((s) => s.id === params["session_id"]);
      if (method === "session.list") return { sessions: sessions.map((s) => ({ session_id: s.id, label: s.label })) };
      if (method === "session.create") { sessions.push({ id: "session:new", label: params["label"] as string, blocks: [] }); return { session_id: "session:new" }; }
      if (method === "session.new_window") {
        const commands: string[][] = [];
        const walk = (node: RexLayoutNode) => { if ("block" in node) commands.push(node.block.options.command); else { walk(node.split.before); walk(node.split.after); } };
        walk(params["layout"] as RexLayoutNode);
        const ids = commands.map((command, i) => { session!.blocks.push({ id: `new/b${i}`, records: newRecords(command) }); return `new/b${i}`; });
        return { window_id: "window:1", block_ids: ids };
      }
      if (method === "session.list_blocks") return { blocks: session!.blocks.map((b) => ({ block_id: b.id, placement: "placed" })) };
      if (method === "com.superlogical.terminal.process") return { last_exit: null };
      if (method === RECORDS) return { records: session!.blocks.find((b) => b.id === params["block_id"])?.records ?? [] };
      if (method === "session.focus_block") return {};
      throw new Error(`unexpected ${method}`);
    },
  };
  return { transport, requests };
}

interface FakeClient { pid: number; session: string; readOnly?: boolean }
interface FakeProcess { pid: number; ppid: number; args: string }

/** The daemon tmux server's clients (pid, session, mode), as `tmux list-clients` prints them, and the process table, as
 *  `ps -o pid=,ppid=,args=` prints it. */
function fakeExec(clients: FakeClient[], processes: FakeProcess[]) {
  return async (file: string, args: string[]): Promise<string> => {
    if (file === "/bin/sh") return "/usr/bin/tmux\n";
    if (file === "/usr/bin/tmux" && args.includes("list-clients")) return clients.map((c) => `${c.pid}\t${c.session}\t${c.readOnly ? 1 : 0}\t`).join("\n");
    if (file === "/bin/ps") return processes.map((p) => `${String(p.pid).padStart(6)} ${String(p.ppid).padStart(6)} ${p.args}`).join("\n");
    throw new Error(`unexpected ${file}`);
  };
}
/** A tile's own process, running its attach program (the file exec'd it, so the pid is the record's owner). */
const tileProcess = (pid: number, pane: ComposedPane): FakeProcess => ({ pid, ppid: 1, args: pane.attachArgv!.join(" ") });

const methods = (requests: Array<{ method: string }>) => requests.map((r) => r.method);
const noWait = async () => {};

describe("rex restart: tiles Rex can restart", () => {
  it("runs each tile's composed attach program from an OpenRig tile file, so Rex's record is a short command", async () => {
    const dir = tempDir();
    const { transport, requests } = fakeRex([]);
    const res = await new RexAdapter({ transport, sleep: noWait, tileDir: dir }).openView(viewOf([pane("a@r"), pane("b@r", true)]));
    expect(res.opened).toEqual(["a@r", "b@r"]);
    const window = requests.find((r) => r.method === "session.new_window")!.params["layout"] as { split: { before: RexLayoutNode; after: RexLayoutNode } };
    const commands = [window.split.before, window.split.after].map((node) => ("block" in node ? node.block.options.command : []));
    const real = realpathSync(dir);
    expect(commands.map((c) => c[0])).toEqual(["/bin/sh", "/bin/sh"]);
    commands.forEach((command, i) => {
      expect(command).toHaveLength(2);
      expect(path.dirname(command[1]!)).toBe(real);
      // The file runs the same composed program the tile ran inline: same server, mode and seat.
      expect(readFileSync(command[1]!, "utf8")).toContain(`exec ${attachArgv(i ? "b@r" : "a@r", i === 1).map((a) => `'${a.replace(/'/g, `'"'"'`)}'`).join(" ")}\n`);
    });
    expect(commands[0]![1]).not.toBe(commands[1]![1]);
  });

  it("keeps the inline attach program when no tile folder is set, as before", async () => {
    const { transport, requests } = fakeRex([]);
    await new RexAdapter({ transport, sleep: noWait }).openView(viewOf([pane("a@r")]));
    const layout = requests.find((r) => r.method === "session.new_window")!.params["layout"] as { block: { options: { command: string[] } } };
    expect(layout.block.options.command).toEqual(["sh", "-c", pane("a@r").paneCommand]);
  });

  it("the tile file reports a record Rex accepts, from the attach program's own pid, and keeps the token from it", () => {
    const dir = tempDir();
    const file = path.join(dir, "tile.sh");
    const out = path.join(dir, "record");
    const script = rexTileScript(file, ["/bin/sh", "-c", 'printf "%s|%s" "${OSC7577_TOKEN-unset}" "$$"']);
    // A test has no terminal, so the record goes to a file instead of /dev/tty; nothing else changes.
    writeFileSync(file, script.replace("> /dev/tty", `> '${out}'`));
    const [token, pid] = execFileSync("/bin/sh", [file], { env: { PATH: process.env["PATH"], OSC7577_TOKEN: "t0ken" }, encoding: "utf8" }).split("|");
    expect(token).toBe("unset");
    const record = readFileSync(out, "utf8");
    expect(record.startsWith("\u001b]7577;") && record.endsWith("\u001b\\")).toBe(true);
    const [body, mac] = record.slice(7, -2).split(":mac=");
    expect(body).toMatch(new RegExp(`^pid=${pid}:time=[1-9][0-9]*:argv=`));
    expect(body!.split(":argv=")[1]!.split(",").map((b) => Buffer.from(b, "base64").toString())).toEqual(["/bin/sh", file]);
    expect(mac).toBe(createHash("sha256").update(`${body}:t0ken`).digest("hex"));
  });

  it("reports nothing without a token, and still attaches", () => {
    const dir = tempDir();
    const file = path.join(dir, "tile.sh");
    writeFileSync(file, rexTileScript(file, ["/bin/echo", "attached"]));
    expect(execFileSync("/bin/sh", [file], { env: { PATH: process.env["PATH"] }, encoding: "utf8" })).toBe("attached\n");
  });

  it("names the same file for the same view, place and attach program, and another for any other", () => {
    const dir = rexTileDir(tempDir());
    const first = writeRexTileFile(dir, attachArgv("a@r"), "owner-1");
    expect(writeRexTileFile(dir, attachArgv("a@r"), "owner-1")).toBe(first);
    expect(writeRexTileFile(dir, attachArgv("a@r", true), "owner-1")).not.toBe(first);
    expect(writeRexTileFile(dir, attachArgv("a@r"), "owner-2")).not.toBe(first);
  });

  it("says how to let Rex restart the tiles when Rex keeps their record but doesn't trust it", async () => {
    const dir = tempDir();
    const untrusted = (command: string[]) => [{ owner: { pid: 7 }, program: "sh", command, trusted: false, untrusted_reason: "no rule" }];
    const { transport } = fakeRex([], untrusted);
    const res = await new RexAdapter({ transport, sleep: noWait, tileDir: dir }).openView(viewOf([pane("a@r")]));
    const rule = rexTrustRule(realpathSync(dir));
    expect(rule).toBe(`rex.set("resume.trust.openrig-tiles", { command = { "/bin/sh", rex.match.under(${JSON.stringify(realpathSync(dir))}) } })`);
    expect(res.notes).toEqual([expect.stringContaining(rule)]);
    expect(res.notes![0]).toContain("rex config reload");
  });

  it("says nothing more once Rex trusts the tiles, and says so plainly when Rex shows no record", async () => {
    const trusted = fakeRex([], (command) => [{ owner: { pid: 7 }, command, trusted: true, rule: "openrig-tiles" }]);
    expect((await new RexAdapter({ transport: trusted.transport, sleep: noWait, tileDir: tempDir() }).openView(viewOf([pane("a@r")]))).notes).toBeUndefined();
    const none = fakeRex([]);
    expect((await new RexAdapter({ transport: none.transport, sleep: noWait, tileDir: tempDir() }).openView(viewOf([pane("a@r")]))).notes)
      .toEqual(["Rex didn't show a restart record for these tiles, so they may not come back after Rex restarts."]);
  });
});

describe("rex restart: reopening reuses the session OpenRig opened for the view", () => {
  /** The tile files an open of `view` writes, in layout order: what Rex's records name in that view's session. */
  async function tileFiles(dir: string, view: ComposedView): Promise<string[]> {
    const { transport, requests } = fakeRex([]);
    await new RexAdapter({ transport, sleep: noWait, tileDir: dir }).openView(view);
    const files: string[] = [];
    const walk = (node: RexLayoutNode) => {
      if ("block" in node) { if (node.block.options.command[0] === "/bin/sh") files.push(node.block.options.command[1]!); }
      else { walk(node.split.before); walk(node.split.after); }
    };
    for (const r of requests.filter((r) => r.method === "session.new_window")) walk(r.params["layout"] as RexLayoutNode);
    return files;
  }
  /** A session as Rex holds it after a restart: each tile block's record names its file, with its owner's pid. */
  const restored = (files: string[], owners: number[], extra: Partial<Session> = {}): Session => ({
    id: "session:restored", label: "acme",
    blocks: files.map((file, i) => ({ id: `old/b${i}`, records: [{ owner: { pid: owners[i] }, command: ["/bin/sh", file], trusted: true }] })),
    ...extra,
  });
  const reopen = (sessions: Session[], dir: string, view: ComposedView, exec: ReturnType<typeof fakeExec>) => {
    const rex = fakeRex(sessions);
    return { rex, result: new RexAdapter({ transport: rex.transport, sleep: noWait, tileDir: dir, exec }).openView(view, { reuseLive: true }) };
  };

  it("focuses the session that shows this view, a writable tile attached to its seat and a read-only tile mirroring its own", async () => {
    const dir = tempDir();
    const panes = [pane("a@r"), pane("b@r", true)];
    const view = viewOf(panes);
    // The writable tile's tmux client runs as its program's child (the managed follow loop); the read-only tile is no client.
    const exec = fakeExec([{ pid: 5555, session: "a@r" }], [tileProcess(4242, panes[0]!), { pid: 5555, ppid: 4242, args: "tmux attach" }, tileProcess(4343, panes[1]!)]);
    const { rex, result } = reopen([restored(await tileFiles(dir, view), [4242, 4343])], dir, view, exec);
    const res = await result;
    expect(res).toMatchObject({ ok: true, opened: [], pages: 0, space: { id: "session:restored", label: "acme" }, reusedWorkspace: { id: "session:restored", tabId: "old/b0", view: "rig:acme" } });
    expect(res.notes).toEqual(['Rex session "acme" already shows this view with every tile live, so it was reused; nothing new was opened.']);
    expect(methods(rex.requests)).not.toContain("session.create");
    expect(rex.requests.find((r) => r.method === "session.focus_block")!.params).toEqual({ session_id: "session:restored", block_id: "old/b0" });
  });

  it("reuses a read-only view, whose tiles are no tmux clients", async () => {
    const dir = tempDir();
    const panes = [pane("b@r", true)];
    const exec = fakeExec([], [tileProcess(4343, panes[0]!)]);
    const res = await reopen([restored(await tileFiles(dir, viewOf(panes)), [4343])], dir, viewOf(panes), exec).result;
    expect(res.reusedWorkspace).toEqual({ id: "session:restored", tabId: "old/b0", view: "rig:acme" });
  });

  it("doesn't take another view's session that shows the same seats", async () => {
    const dir = tempDir();
    const panes = [pane("a@r")];
    const exec = fakeExec([{ pid: 4242, session: "a@r" }], [tileProcess(4242, panes[0]!)]);
    const files = await tileFiles(dir, viewOf(panes, { id: "saved:one", viewDescriptor: { kind: "fixed", name: "one" } }));
    const res = await reopen([restored(files, [4242])], dir, viewOf(panes, { id: "saved:two", viewDescriptor: { kind: "fixed", name: "two" } }), exec).result;
    expect(res.reusedWorkspace).toBeUndefined();
    expect(res.space).toEqual({ id: "session:new", label: expect.any(String) });
  });

  it("doesn't take a session of the same id opened as another kind of view", async () => {
    const dir = tempDir();
    const panes = [pane("a@r")];
    const exec = fakeExec([{ pid: 4242, session: "a@r" }], [tileProcess(4242, panes[0]!)]);
    const files = await tileFiles(dir, viewOf(panes, { viewDescriptor: { kind: "following", name: "rig:acme" } }));
    const res = await reopen([restored(files, [4242])], dir, viewOf(panes, { viewDescriptor: { kind: "fixed", name: "acme" } }), exec).result;
    expect(res.reusedWorkspace).toBeUndefined();
  });

  it("doesn't take a session showing this view's seats in another arrangement", async () => {
    const dir = tempDir();
    const [a, b] = [pane("a@r"), pane("b@r")];
    const exec = fakeExec([{ pid: 4242, session: "a@r" }, { pid: 4343, session: "b@r" }], [tileProcess(4242, a), tileProcess(4343, b)]);
    const files = await tileFiles(dir, viewOf([b, a]));
    const res = await reopen([restored(files, [4343, 4242])], dir, viewOf([a, b]), exec).result;
    expect(res.reusedWorkspace).toBeUndefined();
  });

  it("keeps a session whose writable tile's client now shows another seat, and opens a new one", async () => {
    const dir = tempDir();
    const panes = [pane("a@r")];
    const exec = fakeExec([{ pid: 5555, session: "other@r" }], [tileProcess(4242, panes[0]!), { pid: 5555, ppid: 4242, args: "tmux attach" }]);
    const res = await reopen([restored(await tileFiles(dir, viewOf(panes)), [4242])], dir, viewOf(panes), exec).result;
    expect(res.reusedWorkspace).toBeUndefined();
    expect(res.notes).toContain('Rex session "acme" holds this view, but not every tile still shows its seat, so it was kept and a new session opened.');
  });

  it("keeps a session whose writable tile's client is read-only", async () => {
    const dir = tempDir();
    const panes = [pane("a@r")];
    const exec = fakeExec([{ pid: 4242, session: "a@r", readOnly: true }], [tileProcess(4242, panes[0]!)]);
    const res = await reopen([restored(await tileFiles(dir, viewOf(panes)), [4242])], dir, viewOf(panes), exec).result;
    expect(res.reusedWorkspace).toBeUndefined();
  });

  it("keeps a read-only view whose observer has ended, or whose process now runs another seat's", async () => {
    const dir = tempDir();
    const panes = [pane("b@r", true)];
    const files = await tileFiles(dir, viewOf(panes));
    const ended = await reopen([restored(files, [4343])], dir, viewOf(panes), fakeExec([], [])).result;
    expect(ended.reusedWorkspace).toBeUndefined();
    const other = await reopen([restored(files, [4343])], dir, viewOf(panes), fakeExec([], [tileProcess(4343, pane("c@r", true))])).result;
    expect(other.reusedWorkspace).toBeUndefined();
  });

  it("never takes an unrelated session with the same name: it opens a new one and leaves that one alone", async () => {
    const dir = tempDir();
    const mine: Session = { id: "session:person", label: "acme", blocks: [{ id: "p/b0", records: [] }] };
    const { rex, result } = reopen([mine], dir, viewOf([pane("a@r")]), fakeExec([], []));
    const res = await result;
    expect(res).toMatchObject({ ok: true, opened: ["a@r"], space: { id: "session:new", label: "acme (2)" } });
    expect(res.reusedWorkspace).toBeUndefined();
    expect(rex.requests.filter((r) => r.params["session_id"] === "session:person").map((r) => r.method)).toEqual(["session.list_blocks", RECORDS]);
  });

  it("says when it couldn't read a session's tiles, instead of treating them as absent", async () => {
    const dir = tempDir();
    const panes = [pane("a@r")];
    const rex = fakeRex([restored(await tileFiles(dir, viewOf(panes)), [4242])]);
    const request = rex.transport.request;
    rex.transport.request = async (method, params) => {
      if (method === "session.list_blocks" && (params as Record<string, unknown>)["session_id"] === "session:restored") throw new Error("timed out");
      return request(method, params);
    };
    const exec = fakeExec([{ pid: 4242, session: "a@r" }], [tileProcess(4242, panes[0]!)]);
    const res = await new RexAdapter({ transport: rex.transport, sleep: noWait, tileDir: dir, exec }).openView(viewOf(panes), { reuseLive: true });
    expect(res.reusedWorkspace).toBeUndefined();
    expect(res.notes).toContain("Rex didn't answer OpenRig's read of 1 session's tiles (timed out), so one of them may already show this view; this open adds a session.");
  });

  it("opens a new session without looking when reuse isn't asked for", async () => {
    const dir = tempDir();
    const panes = [pane("a@r")];
    const { transport, requests } = fakeRex([restored(await tileFiles(dir, viewOf(panes)), [4242])]);
    const res = await new RexAdapter({ transport, sleep: noWait, tileDir: dir, exec: fakeExec([{ pid: 4242, session: "a@r" }], [tileProcess(4242, panes[0]!)]) }).openView(viewOf(panes));
    expect(res.reusedWorkspace).toBeUndefined();
    expect(requests.some((r) => r.params["session_id"] === "session:restored")).toBe(false);
  });
});

describe("rex restart: the reuse search's bounds and its setup advice", () => {
  async function filesOf(dir: string, view: ComposedView): Promise<string[]> {
    const { transport, requests } = fakeRex([]);
    await new RexAdapter({ transport, sleep: noWait, tileDir: dir }).openView(view);
    const files: string[] = [];
    const walk = (node: RexLayoutNode) => {
      if ("block" in node) { if (node.block.options.command[0] === "/bin/sh") files.push(node.block.options.command[1]!); }
      else { walk(node.split.before); walk(node.split.after); }
    };
    for (const r of requests.filter((r) => r.method === "session.new_window")) walk(r.params["layout"] as RexLayoutNode);
    return files;
  }

  it("gives the whole search one budget, each request only what's left, and opens a session once it's spent", async () => {
    const dir = tempDir();
    // Three unrelated sessions, each with a plain shell block; every Rex call here takes 6 s of the clock.
    const sessions: Session[] = ["a", "b", "c"].map((name) => ({ id: `session:${name}`, label: name, blocks: [{ id: `${name}/b0`, records: [] }] }));
    const rex = fakeRex(sessions);
    let clock = 0;
    const timeouts: Array<{ method: string; timeoutMs: number | undefined }> = [];
    const inner = rex.transport.request;
    rex.transport.request = async (method, params, timeoutMs?: number) => {
      timeouts.push({ method, timeoutMs });
      const reply = await inner(method, params);
      clock += 6_000;
      return reply;
    };
    const res = await new RexAdapter({ transport: rex.transport, sleep: noWait, tileDir: dir, now: () => clock, exec: fakeExec([], []) })
      .openView(viewOf([pane("a@r")]), { reuseLive: true });
    const search = timeouts.filter((t) => ["session.list", "session.list_blocks", "com.superlogical.terminal.program_resume_records"].includes(t.method)).slice(0, 3);
    expect(search.map((t) => t.timeoutMs)).toEqual([REX_REUSE_BUDGET_MS, REX_REUSE_BUDGET_MS - 6_000, REX_REUSE_BUDGET_MS - 12_000]);
    expect(res.notes).toContain(`OpenRig stopped looking for a Rex session that already shows this view after ${REX_REUSE_BUDGET_MS / 1000} s, so this open adds a session.`);
    expect(res).toMatchObject({ ok: true, opened: ["a@r"], space: { id: "session:new" } });
    // Session "a" was never asked for its blocks: the search stopped when its budget was spent.
    expect(rex.requests.some((r) => r.method === "session.list_blocks" && r.params["session_id"] === "session:a")).toBe(false);
  });

  /** The CLI's wait for an open's reply. */
  const CLI_WAIT_MS = 45_000;
  /** The longest the CLI transport takes to end a rex run after its timeout, when the run ignores SIGTERM: stopGroup's
   *  bounded waits (no signal, SIGTERM, SIGKILL) and the reap, 1 s each. */
  const STOP_GRACE_MS = 4_000;

  /**
   * The production CLI transport over a fake `rex` on a clock: a run answers from `fakeRex` in 10 ms, and a run of a
   * method in `silent` never answers, so it lasts its whole timeout plus the stop grace and then fails, as spawnRex's
   * does. `runs` records when each started and ended.
   */
  function clockedRex(sessions: Session[], silent: string[]) {
    const rex = fakeRex(sessions);
    const clock = { now: 0 };
    const runs: Array<{ method: string; timeoutMs: number; end: number }> = [];
    const run: RexRun = async (argv, stdin, timeoutMs) => {
      const method = argv[argv.length - 2]!;
      if (method === "server.version") return JSON.stringify({ rex_version: "1" });
      if (method === "server.status") return JSON.stringify({ instance_id: "inst-1" });
      if (silent.includes(method)) {
        clock.now += timeoutMs + STOP_GRACE_MS;
        runs.push({ method, timeoutMs, end: clock.now });
        throw new RexRunError(`did not answer within ${timeoutMs} ms`, null);
      }
      const reply = await rex.transport.request(method, JSON.parse(stdin));
      clock.now += 10;
      runs.push({ method, timeoutMs, end: clock.now });
      return JSON.stringify(reply);
    };
    return { transport: createRexCliTransport({ run, binary: () => "rex" }), clock, runs, sleep: async (ms: number) => { clock.now += ms; } };
  }

  it("reads the open sessions once, so a silent list leaves the open inside the CLI's wait", async () => {
    const rex = clockedRex([{ id: "session:a", label: "a", blocks: [] }], ["session.list"]);
    const res = await new RexAdapter({ transport: rex.transport, sleep: rex.sleep, tileDir: tempDir(), now: () => rex.clock.now, exec: fakeExec([], []) })
      .openView(viewOf([pane("a@r")]), { reuseLive: true });
    expect(res).toMatchObject({ ok: true, opened: ["a@r"], space: { id: "session:new" } });
    expect(res.notes).toContain(`Rex didn't list its sessions (rex session.list: did not answer within ${REX_REUSE_BUDGET_MS} ms), so OpenRig couldn't tell whether one already shows this view; this open adds a session.`);
    // The search's list isn't asked for again before the open, and every run ended inside the CLI's wait.
    expect(rex.runs.filter((r) => r.method === "session.list")).toHaveLength(1);
    expect(Math.max(...rex.runs.map((r) => r.end), rex.clock.now)).toBeLessThanOrEqual(CLI_WAIT_MS);
  });

  it("ends a silent create inside the CLI's wait and says the session may exist", async () => {
    const rex = clockedRex([{ id: "session:a", label: "a", blocks: [] }], ["session.list", "session.create"]);
    const res = await new RexAdapter({ transport: rex.transport, sleep: rex.sleep, tileDir: tempDir(), now: () => rex.clock.now, exec: fakeExec([], []) })
      .openView(viewOf([pane("a@r")]), { reuseLive: true });
    expect(res).toMatchObject({ ok: false, code: "rex_outcome_unknown" });
    expect(res.error).toContain("it may exist. Check Rex before retrying.");
    // No creation runs on after the caller stopped waiting: the create run ended inside the wait and the caller heard so.
    const create = rex.runs.find((r) => r.method === "session.create")!;
    expect(create.end).toBeLessThanOrEqual(CLI_WAIT_MS);
    expect(rex.clock.now).toBeLessThanOrEqual(CLI_WAIT_MS);
  });

  it("ends the tmux and process reads with the search's budget, then opens a session inside the CLI's wait", async () => {
    const dir = tempDir();
    const panes = [pane("a@r")];
    const files = await filesOf(dir, viewOf(panes));
    const held: Session = { id: "session:restored", label: "acme", blocks: [{ id: "old/b0", records: [{ owner: { pid: 4242 }, command: ["/bin/sh", files[0]], trusted: true }] }] };
    const rex = clockedRex([held], []);
    // tmux never answers its client list, so the read lasts until it's ended: at its timeout, or 30 s without one.
    const reads: Array<{ file: string; timeoutMs: number | undefined; end: number }> = [];
    const inner = fakeExec([{ pid: 4242, session: "a@r" }], [tileProcess(4242, panes[0]!)]);
    const exec = async (file: string, args: string[], timeoutMs?: number) => {
      if (args.includes("list-clients")) {
        rex.clock.now += timeoutMs ?? TMUX_EXEC_TIMEOUT_MS;
        reads.push({ file, timeoutMs, end: rex.clock.now });
        throw new Error("ended at its deadline");
      }
      reads.push({ file, timeoutMs, end: rex.clock.now });
      return inner(file, args);
    };
    const res = await new RexAdapter({ transport: rex.transport, sleep: rex.sleep, tileDir: dir, now: () => rex.clock.now, exec })
      .openView(viewOf(panes), { reuseLive: true });
    expect(reads.every((r) => r.timeoutMs !== undefined && r.timeoutMs <= REX_REUSE_BUDGET_MS)).toBe(true);
    expect(reads.find((r) => r.file === "/usr/bin/tmux")!.end).toBeLessThanOrEqual(REX_REUSE_BUDGET_MS);
    expect(res.notes).toContain(`OpenRig stopped looking for a Rex session that already shows this view after ${REX_REUSE_BUDGET_MS / 1000} s, so this open adds a session.`);
    expect(res).toMatchObject({ ok: true, opened: ["a@r"], space: { id: "session:new" } });
    expect(rex.clock.now).toBeLessThanOrEqual(CLI_WAIT_MS);
  });

  it("keeps the trust advice when it reuses a session whose tiles Rex doesn't trust yet", async () => {
    const dir = tempDir();
    const panes = [pane("a@r")];
    const files = await filesOf(dir, viewOf(panes));
    const untrusted: Session = { id: "session:restored", label: "acme", blocks: [{ id: "old/b0", records: [{ owner: { pid: 4242 }, command: ["/bin/sh", files[0]], trusted: false, untrusted_reason: "no_rule" }] }] };
    const rex = fakeRex([untrusted]);
    const exec = fakeExec([{ pid: 4242, session: "a@r" }], [tileProcess(4242, panes[0]!)]);
    const res = await new RexAdapter({ transport: rex.transport, sleep: noWait, tileDir: dir, exec }).openView(viewOf(panes), { reuseLive: true });
    expect(res.reusedWorkspace).toEqual({ id: "session:restored", tabId: "old/b0", view: "rig:acme" });
    expect(res.notes).toEqual([
      'Rex session "acme" already shows this view with every tile live, so it was reused; nothing new was opened.',
      expect.stringContaining(rexTrustRule(realpathSync(dir))),
    ]);
  });
});
