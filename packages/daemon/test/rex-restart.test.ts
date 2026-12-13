import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RexAdapter } from "../src/domain/terminal/rex-adapter.js";
import type { RexLayoutNode } from "../src/domain/terminal/rex-layout.js";
import { rexTileDir, rexTileScript, rexTrustRule, writeRexTileFile } from "../src/domain/terminal/rex-tile-files.js";
import type { RexTransport } from "../src/domain/terminal/rex-transport.js";
import type { ComposedPane, ComposedView } from "../src/domain/terminal/terminal-provider.js";

const RECORDS = "com.superlogical.terminal.program_resume_records";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(path.join(tmpdir(), "rex-tiles-")); dirs.push(dir); return dir; };

const attachArgv = (seat: string, readOnly = false) =>
  ["/bin/sh", "-c", `echo attach ${readOnly ? "-r " : ""}"$1"`, "openrig-tile", seat, "/usr/bin/tmux", "-L", "openrig"];
const pane = (seat: string, readOnly = false): ComposedPane => ({
  seat, label: seat, readOnly, attachArgv: attachArgv(seat, readOnly), paneCommand: attachArgv(seat, readOnly).join(" "),
});
const viewOf = (panes: ComposedPane[]): ComposedView => ({ id: "rig:acme", opened: panes, absent: [], degraded: [], pages: [panes], localTmuxServer: ["-L", "openrig"] });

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

/** The daemon tmux server's clients and the process table: `clients` are tmux client pids, `parents` maps pid to ppid. */
function fakeExec(clients: string[], parents: Record<string, string>) {
  return async (file: string, args: string[]): Promise<string> => {
    if (file === "/bin/sh") return "/usr/bin/tmux\n";
    if (file === "/usr/bin/tmux" && args.includes("list-clients")) return clients.map((pid) => `${pid}\tacme\t0\t`).join("\n");
    if (file === "/bin/ps") return Object.entries(parents).map(([pid, ppid]) => `${pid} ${ppid}`).join("\n");
    throw new Error(`unexpected ${file}`);
  };
}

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

  it("names the same file for the same attach program, and keeps its content", () => {
    const dir = rexTileDir(tempDir());
    const first = writeRexTileFile(dir, attachArgv("a@r"));
    expect(writeRexTileFile(dir, attachArgv("a@r"))).toBe(first);
    expect(writeRexTileFile(dir, attachArgv("a@r", true))).not.toBe(first);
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
  /** A session restored after a Rex restart: each block's record names this view's tile file, with its owner's pid. */
  function restored(dir: string, panes: ComposedPane[], owners: number[], extra: Partial<Session> = {}): Session {
    const real = rexTileDir(dir);
    return {
      id: "session:restored", label: "acme",
      blocks: panes.map((p, i) => ({ id: `old/b${i}`, records: [{ owner: { pid: owners[i] }, command: ["/bin/sh", writeRexTileFile(real, p.attachArgv!)], trusted: true }] })),
      ...extra,
    };
  }

  it("focuses the session whose tiles are this view's, every one attached, and opens nothing", async () => {
    const dir = tempDir();
    const panes = [pane("a@r"), pane("b@r", true)];
    const { transport, requests } = fakeRex([restored(dir, panes, [4242, 4343])]);
    // a@r's client is a child of its tile (the managed loop); b@r's tile exec'd tmux, so the client is the owner.
    const exec = fakeExec(["5555", "4343"], { "5555": "4242", "4242": "1", "4343": "1" });
    const res = await new RexAdapter({ transport, sleep: noWait, tileDir: dir, exec }).openView(viewOf(panes), { reuseLive: true });
    expect(res).toMatchObject({
      ok: true, opened: [], pages: 0, space: { id: "session:restored", label: "acme" },
      reusedWorkspace: { id: "session:restored", tabId: "old/b0", view: "rig:acme" },
    });
    expect(res.notes).toEqual(['Rex session "acme" already shows this view with every tile attached, so it was reused; nothing new was opened.']);
    expect(methods(requests)).not.toContain("session.create");
    expect(requests.find((r) => r.method === "session.focus_block")!.params).toEqual({ session_id: "session:restored", block_id: "old/b0" });
  });

  it("never takes an unrelated session with the same name: it opens a new one and leaves that one alone", async () => {
    const dir = tempDir();
    const mine: Session = { id: "session:person", label: "acme", blocks: [{ id: "p/b0", records: [] }] };
    const { transport, requests } = fakeRex([mine]);
    const res = await new RexAdapter({ transport, sleep: noWait, tileDir: dir, exec: fakeExec([], {}) }).openView(viewOf([pane("a@r")]), { reuseLive: true });
    expect(res).toMatchObject({ ok: true, opened: ["a@r"], space: { id: "session:new", label: "acme (2)" } });
    expect(res.reusedWorkspace).toBeUndefined();
    expect(requests.filter((r) => r.params["session_id"] === "session:person").map((r) => r.method)).toEqual(["session.list_blocks", RECORDS]);
  });

  it("keeps a session that holds this view but has a tile no longer attached, and opens a new one", async () => {
    const dir = tempDir();
    const panes = [pane("a@r"), pane("b@r")];
    const { transport, requests } = fakeRex([restored(dir, panes, [4242, 4343])]);
    const exec = fakeExec(["5555"], { "5555": "4242" });
    const res = await new RexAdapter({ transport, sleep: noWait, tileDir: dir, exec }).openView(viewOf(panes), { reuseLive: true });
    expect(res).toMatchObject({ ok: true, opened: ["a@r", "b@r"], space: { id: "session:new" } });
    expect(res.notes).toContain('Rex session "acme" holds this view, but not every tile is attached to its seat, so it was kept and a new session opened.');
    expect(methods(requests)).not.toContain("session.focus_block");
  });

  it("doesn't reuse a session showing other seats", async () => {
    const dir = tempDir();
    const { transport } = fakeRex([restored(dir, [pane("a@r")], [4242])]);
    const exec = fakeExec(["4242"], {});
    const res = await new RexAdapter({ transport, sleep: noWait, tileDir: dir, exec }).openView(viewOf([pane("a@r"), pane("b@r")]), { reuseLive: true });
    expect(res.reusedWorkspace).toBeUndefined();
    expect(res.opened).toEqual(["a@r", "b@r"]);
  });

  it("opens a new session without looking when reuse isn't asked for", async () => {
    const dir = tempDir();
    const panes = [pane("a@r")];
    const { transport, requests } = fakeRex([restored(dir, panes, [4242])]);
    const res = await new RexAdapter({ transport, sleep: noWait, tileDir: dir, exec: fakeExec(["4242"], {}) }).openView(viewOf(panes));
    expect(res.reusedWorkspace).toBeUndefined();
    expect(requests.some((r) => r.params["session_id"] === "session:restored")).toBe(false);
  });
});
