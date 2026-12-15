import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TerminalService } from "../src/domain/terminal/terminal-service.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { HerdrFollowView } from "../src/domain/terminal/herdr-follow-view.js";
import { composeView } from "../src/domain/terminal/view-composer.js";
import type { ComposedView } from "../src/domain/terminal/terminal-provider.js";
import type { ViewerPane } from "../src/domain/terminal/herdr-viewer.js";
import { inspectComposerInput } from "../src/domain/session-transport.js";
import type { ComposerSnapshot } from "../src/domain/composer-prompts.js";
import { codexTwoRowComposer } from "./fixtures/codex-two-row-composer.js";
import { tileAttachArgv078, tileAttachArgv079, tileAttachArgv0710 } from "../src/domain/terminal/earlier-tile-attach.js";
import { pinnedTileAttachArgv } from "../src/domain/terminal/tile-attach.js";
import { pinnedTileAttachArgv0723 } from "../src/domain/terminal/earlier-tile-attach-0723.js";
import { pinnedTileAttachArgv0724 } from "../src/domain/terminal/earlier-tile-attach-0724.js";
import { pinnedTileAttachArgv0726 } from "../src/domain/terminal/earlier-tile-attach-0726.js";

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const socket = "/tmp/follow-provider.sock";
export function task(seats: string[], complete = true): ComposedView {
  const composed = composeView("qitem:task", seats.map(seat => ({ seat, label: seat, host: null, alive: true,
    tmuxSession: seat, readOnly: false })), { resolveHost: () => null, localTmux: "/usr/bin/tmux", localTmuxServer: ["-S", "/tmp/follow-seats.sock"] });
  return { ...composed, task: { kind: "qitem", id: "task", qitemId: "task", name: "Example task", complete, issues: complete ? [] : ["read failed"],
    members: seats.map(seat => ({ key: { hostId: "self", nodeId: seat }, seat, obligations: [{ qitemId: seat, state: "in-progress" }],
      availability: "available", viewerStatus: "not-provisioned" })) } };
}
function fixture(platform: NodeJS.Platform = "linux", status = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "following-test-")); roots.push(root);
  const panes = new Map<string, ViewerPane & { argv: string[] }>();
  const calls: string[][] = [], rpc: Array<{ method: string; params: unknown }> = [], reports: Array<{ method: string; params: Record<string, unknown> }> = [];
  let notAccepted = 0, metadataFails = false;
  const inputs = new Map<string, "empty" | "text" | "unknown">();
  const frames = new Map<string, ComposerSnapshot | null>();
  let transform = (view: ComposedView) => view;
  let reportedCwd: string | null | undefined;
  let changedCreateCwd = false, stripReadyAt = 0;
  let lateFocus: { seat: string; reads: number } | undefined;
  let clock = 100, lostCreate = false, lostClose = false, readsFailed = false, hideViewers = false, failedViewerRun = false, failedProcessRead = false;
  const failedGets = new Set<string>();
  const run = async (args: string[]) => {
    calls.push(args);
    const command = args.slice(0, 2).join(" ");
    if (command === "status server") return JSON.stringify({ version: "0.9.5", protocol: 22, running: true, socket, ...status });
    if (readsFailed) throw new Error("provider read failed");
    if (command === "workspace create" || command === "pane split") {
      const id = `p${calls.length}`;
      const made = { pane_id: id, workspace_id: "w1", terminal_id: `term-${id}`, cwd: args[args.indexOf("--cwd") + 1]!,
        focused: panes.size === 0, argv: ["/bin/bash"] };
      if (changedCreateCwd) made.cwd = tmpdir();
      panes.set(id, made);
      if (lostCreate) { lostCreate = false; throw new Error("lost create response"); }
      return JSON.stringify({ result: { [command === "workspace create" ? "root_pane" : "pane"]: made } });
    }
    if (command === "workspace list") {
      if (args.length !== 2) throw new Error("usage: herdr workspace list");
      return JSON.stringify({ result: { workspaces: [{ workspace_id: "w1" }] } });
    }
    if (command === "pane list") return JSON.stringify({ result: { panes: [...panes.values()].filter(p => !hideViewers || !p.cwd.includes("/viewers/")) } });
    if (command === "pane get") {
      if (failedGets.has(args[2]!)) throw new Error("pane read failed");
      const selected = panes.get(args[2]!); if (!selected) throw new Error("missing pane");
      return JSON.stringify({ result: { pane: { ...selected, cwd: reportedCwd === null ? undefined : reportedCwd ?? selected.cwd } } });
    }
    if (command === "pane process-info" && failedProcessRead && panes.get(args[3]!)!.cwd.includes("/viewers/")) { failedProcessRead = false; throw new Error("first viewer inspection failed"); }
    if (command === "pane process-info") {
      const argv = panes.get(args[3]!)!.argv;
      return JSON.stringify({ result: { process_info: { foreground_processes: [{ argv: argv[0] === "/usr/bin/tail" && Date.now() < stripReadyAt ? ["/bin/zsh"] : argv }] } } });
    }
    if (command === "pane run") {
      const selected = panes.get(args[2]!)!;
      if (args[3]!.includes("/usr/bin/tail -n 30 -F ")) {
        selected.argv = ["/usr/bin/tail", "-n", "30", "-F", args[3]!.match(/-F '([^']+)'$/)![1]!];
      } else {
        if (failedViewerRun) { failedViewerRun = false; throw new Error("first attach dispatch failed"); }
        // The shared composer produces one wrapper per actual seat.
        const command = args[3]!.startsWith("/bin/sh ") ? readFileSync(args[3]!.slice(9, -1), "utf8") : args[3]!;
        const seat = ["a", "b", "c", "d"].find(s => command.includes(`'${s}'`))!;
        selected.argv = ["/usr/bin/tmux", "-S", "/tmp/follow-seats.sock", "-u", "attach", "-f", "ignore-size", "-t", `$${seat}`];
      }
      return "";
    }
    if (command === "pane close") {
      panes.delete(args[2]!);
      if (lostClose) { lostClose = false; throw new Error("lost close response"); }
      return "";
    }
    if (command === "pane report-metadata") { if (metadataFails) throw new Error("metadata refused"); return ""; }
    throw new Error(`Unexpected operation ${args}`);
  };
  const create = () => new HerdrFollowView({ root, socketPath: socket, platform, run,
    now: () => clock, input: async target => {
      if (lateFocus?.seat === target.seat && ++lateFocus.reads === 2) {
        for (const selected of panes.values()) selected.focused = selected.argv.at(-1) === `$${target.seat}`;
      }
      if (frames.has(target.seat)) return inspectComposerInput(frames.get(target.seat) ?? null, "codex").state;
      return inputs.get(target.seat) ?? "empty";
    },
    inspect: async argv => ({ sessionId: `$${argv[4]}`, nodeId: argv[4]! }),
    sleep: async () => {},
    transport: { probe: async () => ({ alive: true, version: "0.9.5", protocol: 22 }), request: async (method, params) => {
      // A tile's restart-command report is Herdr state, not focus: kept apart from the focus requests below.
      if (method === "pane.report_agent" || method === "pane.report_agent_session") {
        reports.push({ method, params });
        if (method === "pane.report_agent_session" && notAccepted > 0) { notAccepted--; throw new Error("resume_not_accepted: resume_argv requires the reporter to hold the pane"); }
        return {};
      }
      rpc.push({ method, params });
      const id = (params as { pane_id: string }).pane_id;
      for (const selected of panes.values()) selected.focused = selected.pane_id === id;
      return { type: "pane_focused" };
    } } });
  const provider = create();
  const follow = (seats = ["a", "b", "c"], controls = {}, complete = true, current = async () => true) => provider.follow("qitem:task", transform(task(seats, complete)), { enabled: true, ...controls }, current);
  const journal = () => {
    const directory = path.join(root, readdirSync(root)[0]!, "viewers");
    return path.join(directory, readdirSync(directory).find(name => name.endsWith(".json"))!);
  };
  const exitViewer = (seat: string) => { [...panes.values()].find(p => p.argv.at(-1) === `$${seat}`)!.argv = ["/bin/bash"]; };
  return { root, follow, create, panes, calls, rpc, reports, inputs, frames, exitViewer, journal,
    refuseResume: (times: number) => { notAccepted = times; },
    failMetadata: (fail = true) => { metadataFails = fail; },
    setTransform: (next: (view: ComposedView) => ComposedView) => { transform = next; },
    reportCwd: (cwd: string | null) => { reportedCwd = cwd; },
    changeCreateCwd: () => { changedCreateCwd = true; },
    delayStrip: (ms: number) => { stripReadyAt = Date.now() + ms; },
    failViewerRun: () => { failedViewerRun = true; },
    failProcessRead: () => { failedProcessRead = true; },
    confirmViewer: (seat: string) => { const entry = JSON.parse(readFileSync(journal(), "utf8")).entries[JSON.stringify(["self", seat])]; panes.get(entry.pane.pane_id)!.argv = ["/usr/bin/tmux", "-S", "/tmp/follow-seats.sock", "-u", "attach", "-f", "ignore-size", "-t", `$${seat}`]; },
    hideViewers: () => { hideViewers = true; }, advance: (ms: number) => { clock += ms; },
    loseCreate: () => { lostCreate = true; }, loseClose: () => { lostClose = true; }, failReads: () => { readsFailed = true; },
    failGet: (paneId: string) => { failedGets.add(paneId); },
    changeTarget: () => { transform = view => ({ ...view, opened: view.opened.map(target => target.seat === "a"
      ? { ...target, paneCommand: `${target.paneCommand} --changed`, attachArgv: [...target.attachArgv!.slice(0, 4), "replacement-a", ...target.attachArgv!.slice(5)] } : target) }); },
    focusAfterPlanning: (seat: string) => { lateFocus = { seat, reads: 0 }; },
    focusSeat: (seat: string) => { for (const selected of panes.values()) selected.focused = selected.argv.at(-1) === `$${seat}`; } };
}

describe("stable task-following workspace", () => {
  it("clears the owned strip's shell noise before replacing its shell with tail", async () => {
    const f = fixture();
    expect(await f.follow(["a"])).toMatchObject({ ok: true });
    const command = f.calls.find(args => args[1] === "run" && args[3]?.includes("/usr/bin/tail"))![3]!;
    expect(command).toContain("printf '\\033[2J\\033[3J\\033[H'; exec /usr/bin/tail");
    expect(Buffer.byteLength(command)).toBeLessThan(1024);
  });
  it("checks a dead legacy strip once without restarting it or waiting for first startup", async () => {
    vi.useFakeTimers(); const f = fixture();
    expect(await f.follow(["a"])).toMatchObject({ ok: true });
    const file = path.join(f.root, readdirSync(f.root)[0]!, "canvas.json");
    const saved = JSON.parse(readFileSync(file, "utf8")); delete saved.stripConfirmed;
    writeFileSync(file, JSON.stringify(saved));
    const strip = [...f.panes.values()].find(p => p.argv[0] === "/usr/bin/tail")!;
    strip.argv = ["/bin/zsh"]; f.calls.length = 0;
    let settled = false;
    const refreshed = f.create().follow("qitem:task", task(["a"]), { enabled: true }, async () => true).then(result => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(await refreshed).toMatchObject({ ok: false, code: "follow_unconfirmed" });
    expect(f.calls.filter(args => args[1] === "process-info" && args.at(-1) === strip.pane_id)).toHaveLength(1);
    expect(f.calls.some(args => args[1] === "run")).toBe(false);
  });
  it("confirms a slow first strip without repeating its run", async () => {
    vi.useFakeTimers(); const f = fixture("darwin"); f.delayStrip(6000);
    const opened = f.follow(["a"]); await vi.advanceTimersByTimeAsync(7000);
    expect(await opened).toMatchObject({ ok: true, opened: ["a"] });
    expect(f.calls.filter(args => args[1] === "run" && args[3]?.includes("/usr/bin/tail"))).toHaveLength(1);
  });
  it("reads a previously confirmed strip that later ends as unconfirmed without waiting", async () => {
    vi.useFakeTimers(); const f = fixture();
    expect(await f.follow(["a"])).toMatchObject({ ok: true });
    const strip = [...f.panes.values()].find(p => p.argv[0] === "/usr/bin/tail")!;
    strip.argv = ["/bin/zsh"]; f.calls.length = 0;
    let settled = false;
    const refreshed = f.create().follow("qitem:task", task(["a"]), { enabled: true }, async () => true).then(result => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(await refreshed).toMatchObject({ ok: false, code: "follow_unconfirmed" });
    expect(f.calls.filter(args => args[1] === "process-info" && args.at(-1) === strip.pane_id)).toHaveLength(1);
    expect(f.calls.some(args => args[1] === "run")).toBe(false);
  });
  it("bounds strip confirmation and reconciles a later start without another run", async () => {
    vi.useFakeTimers(); const f = fixture("darwin"); f.delayStrip(20000);
    const opened = f.follow(["a"]); await vi.advanceTimersByTimeAsync(11000);
    expect(await opened).toMatchObject({ ok: false, code: "follow_unconfirmed" });
    expect(JSON.parse(readFileSync(path.join(f.root, readdirSync(f.root)[0]!, "canvas.json"), "utf8")).stripConfirmed).toBe(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(await f.follow(["a"])).toMatchObject({ ok: true, opened: ["a"] });
    expect(f.calls.filter(args => args[1] === "run" && args[3]?.includes("/usr/bin/tail"))).toHaveLength(1);
  });
  it("keeps a canvas that changes generation during strip confirmation unconfirmed", async () => {
    vi.useFakeTimers(); const f = fixture("darwin"); f.delayStrip(6000);
    const opened = f.follow(["a"]); await vi.advanceTimersByTimeAsync(1000);
    const strip = [...f.panes.values()].find(p => p.argv[0] === "/usr/bin/tail")!; strip.terminal_id = "replacement";
    await vi.advanceTimersByTimeAsync(7000);
    expect(await opened).toMatchObject({ ok: false, code: "follow_unconfirmed" });
    expect(f.calls.some(args => args[1] === "split")).toBe(false);
  });

  it("keeps the received strip creation IDs even if its rc already changed cwd", async () => {
    const f = fixture(); f.changeCreateCwd();
    expect(await f.follow(["a"])).toMatchObject({ ok: true, opened: ["a"] });
    expect(f.calls.filter(args => args[1] === "create")).toHaveLength(1);
  });

  it("refuses a new incompatible protocol before effects but keeps an existing canvas on a protocol change", async () => {
    const unsupported = fixture("linux", { protocol: 23 });
    expect(await unsupported.follow()).toMatchObject({ ok: false, code: "follow_unsupported", following: { enabled: false } });
    expect(unsupported.calls.some(args => ["create", "split", "run", "close"].includes(args[1]!))).toBe(false);
    const status = { protocol: 22 }, f = fixture("darwin", status);
    expect(await f.follow(["a"])).toMatchObject({ ok: true }); status.protocol = 23;
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: false, code: "follow_unconfirmed", opened: ["a"] });
    expect(f.calls.filter(args => args[1] === "create")).toHaveLength(1);
  });

  it.each([null, "/home/person"])("uses created IDs when the first live reply has cwd %s", async cwd => {
    const f = fixture("darwin"); f.reportCwd(cwd);
    expect(await f.follow(["a"])).toMatchObject({ ok: true, opened: ["a"] });
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: true, opened: ["a", "b"] });
  });

  it.each(["linux", "darwin"] as const)("follows membership changes on %s with protocol 22 independent of release label", async platform => {
    const f = fixture(platform, { version: "0.9.6" });
    expect(await f.follow(["a"])).toMatchObject({ ok: true, opened: ["a"] });
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: true, opened: ["a", "b"] });
    expect(f.calls.filter(args => args[1] === "create")).toHaveLength(1);
  });

  it("keeps a known strip pane through a directory change and owner handoff", async () => {
    const f = fixture();
    expect(await f.follow(["a"])).toMatchObject({ ok: true, opened: ["a"] });
    const strip = [...f.panes.values()].find(p => p.cwd.endsWith("/strip"))!;
    const identity = [strip.workspace_id, strip.pane_id, strip.terminal_id];
    strip.cwd = tmpdir();
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: true, opened: ["a", "b"] });
    expect([strip.workspace_id, strip.pane_id, strip.terminal_id]).toEqual(identity);
    expect(f.calls.filter(c => c[0] === "workspace" && c[1] === "create")).toHaveLength(1);
  });
  it("resumes a join paused before attach dispatch through its existing journal without changing drafts or focus", async () => {
    const f = fixture(); await f.follow(); f.inputs.set("b", "text"); f.focusSeat("b");
    const before = [...f.panes.values()].map(p => [p.pane_id, p.terminal_id]); const count = f.calls.length; let reads = 0;
    const paused = await f.follow(["a", "b", "c", "d"], {}, true, async () => ++reads !== 4);
    expect(paused.opened).toEqual(["a", "b", "c"]);
    const entry = JSON.parse(readFileSync(f.journal(), "utf8")).entries[JSON.stringify(["self", "d"])];
    expect(entry.phase).toBe("created"); expect(entry.pane).toBeTruthy();
    expect(f.calls.slice(count).filter(c => c[1] === "run")).toHaveLength(0);
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: true, opened: ["a", "b", "c", "d"] });
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: true });
    expect(f.calls.slice(count).filter(c => c[1] === "split")).toHaveLength(1);
    expect(f.calls.slice(count).filter(c => c[1] === "run")).toHaveLength(1);
    expect([...f.panes.values()].slice(0, 4).map(p => [p.pane_id, p.terminal_id])).toEqual(before);
    expect([...f.panes.values()].find(p => p.focused)?.argv.at(-1)).toBe("$b");
    expect(f.inputs.get("b")).toBe("text"); expect(f.rpc).toHaveLength(0);
  });
  it("an unconfirmed older viewer holds the whole view before a new join", async () => {
    const f = fixture(); await f.follow(); f.exitViewer("c"); const count = f.calls.length;
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: false, opened: ["a", "b", "c"], following: { state: "retained" } });
    expect(f.calls.slice(count).some(c => ["run", "close", "split", "create"].includes(c[1]!))).toBe(false);
  });
  it("keeps an already dispatched attach unconfirmed with its original seat, phase and reason", async () => {
    const f = fixture(); await f.follow(); f.exitViewer("a"); const count = f.calls.length;
    const held = await f.follow();
    expect(held).toMatchObject({ ok: false, opened: ["a", "b", "c"] });
    expect(held.error).toContain("a:"); expect(held.error).toContain("starting");
    expect(held.error).toContain("The viewer process is not confirmed");
    await f.follow(); expect(f.calls.slice(count).some(c => ["run", "close", "split"].includes(c[1]!))).toBe(false);
  });
  it("keeps the first dispatch failure in later notices across refresh and recreation", async () => {
    const f = fixture(); await f.follow(); f.focusSeat("b"); f.inputs.set("b", "text"); f.failViewerRun();
    const held = await f.follow(["a", "b", "c", "d"]);
    expect(held.following!.events.at(-1)).toContain("first failure: starting: Viewer effect is unconfirmed: first attach dispatch failed");
    const count = f.calls.length;
    const resumed = f.create();
    for (let i = 0; i < 2; i++) {
      const later = await resumed.follow("qitem:task", task(["a", "b", "c", "d"]), { enabled: true }, async () => true);
      expect(later.following!.events.at(-1)).toContain("current confirmation: starting: The viewer process is not confirmed");
      expect(later.following!.events.at(-1)).toContain("first failure: starting: Viewer effect is unconfirmed: first attach dispatch failed");
    }
    expect(f.calls.slice(count).some(c => ["run", "split", "close", "create"].includes(c[1]!))).toBe(false);
    expect(f.inputs.get("b")).toBe("text");
    expect([...f.panes.values()].find(p => p.argv.at(-1) === "$b")?.focused).toBe(true);
  });
  it("keeps the original failure when membership drops a still-retained uncertain tile", async () => {
    const f = fixture(); await f.follow(); f.exitViewer("a"); f.failProcessRead();
    const first = await f.follow();
    expect(first.error).toContain("first failure: starting: Viewer effect is unconfirmed: first viewer inspection failed");
    const count = f.calls.length;
    const later = await f.follow(["b", "c"]);
    expect(later).toMatchObject({ ok: false, opened: ["a", "b", "c"] });
    expect(later.error).toContain("current confirmation: starting: The viewer process is not confirmed");
    expect(later.error).toContain("first failure: starting: Viewer effect is unconfirmed: first viewer inspection failed");
    expect(f.calls.slice(count).some(c => ["run", "split", "close", "create"].includes(c[1]!))).toBe(false);
  });
  it("clears a resolved failure before reporting a later viewer hold", async () => {
    const f = fixture(); await f.follow(); f.failViewerRun(); await f.follow(["a", "b", "c", "d"]);
    f.confirmViewer("d");
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ opened: ["a", "b", "c", "d"] });
    f.exitViewer("d");
    const held = await f.follow(["a", "b", "c", "d"]);
    expect(held.error).toContain("first failure: starting: The viewer process is not confirmed");
    expect(held.error).not.toContain("first attach dispatch failed");
  });
  it("a known refusal before split preserves its reason and allows a later join", async () => {
    const f = fixture(); await f.follow(); const count = f.calls.length; let reads = 0;
    const held = await f.follow(["a", "b", "c", "d"], {}, true, async () => ++reads !== 3);
    expect(held.opened).toEqual(["a", "b", "c"]);
    expect(held.following!.events.join("\n")).toContain("first failure: creating: Membership changed before the split.");
    expect(f.calls.slice(count).some(c => ["split", "run", "close"].includes(c[1]!))).toBe(false);
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: true, opened: ["a", "b", "c", "d"] });
    expect(f.calls.slice(count).filter(c => c[1] === "split")).toHaveLength(1);
  });
  it("a known pre-split refusal retires its unused intent even when directory cleanup fails", async () => {
    const f = fixture(); await f.follow(); const count = f.calls.length; let reads = 0, retainedFile = "";
    const held = await f.follow(["a", "b", "c", "d"], {}, true, async () => {
      if (++reads !== 3) return true;
      const entry = JSON.parse(readFileSync(f.journal(), "utf8")).entries[JSON.stringify(["self", "d"])];
      retainedFile = path.join(entry.cwd, "retained-note"); writeFileSync(retainedFile, "keep this file");
      return false;
    });
    expect(held.following!.events.join("\n")).toContain("first failure: creating: Membership changed before the split.");
    expect(JSON.parse(readFileSync(f.journal(), "utf8")).entries[JSON.stringify(["self", "d"])]).toBeUndefined();
    expect(readFileSync(retainedFile, "utf8")).toBe("keep this file");
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: true, opened: ["a", "b", "c", "d"] });
    expect(f.calls.slice(count).filter(c => c[1] === "split")).toHaveLength(1);
  });
  it("an uncertain dispatched split keeps its intent even when enumeration is empty", async () => {
    const f = fixture(); await f.follow(); f.loseCreate(); f.hideViewers(); const count = f.calls.length;
    const held = await f.follow(["a", "b", "c", "d"]);
    expect(held.following!.events.join("\n")).toContain("first failure: creating: Viewer effect is unconfirmed: lost create response");
    const before = readFileSync(f.journal(), "utf8");
    await f.follow(["a", "b", "c", "d"]);
    expect(readFileSync(f.journal(), "utf8")).toBe(before);
    expect(f.calls.slice(count).filter(c => c[1] === "split")).toHaveLength(1);
    expect(f.calls.slice(count).filter(c => c[1] === "run")).toHaveLength(0);
  });
  it("a changed terminal identity holds the whole view before joining another member", async () => {
    const f = fixture(); await f.follow();
    [...f.panes.values()].find(p => p.cwd.includes("/viewers/"))!.terminal_id = "other-generation";
    const count = f.calls.length;
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: false, following: { state: "retained" } });
    expect(f.calls.slice(count).some(c => ["run", "split", "close"].includes(c[1]!))).toBe(false);
  });
  it.each(["", "\x1b[2mAsk Codex to do anything\x1b[22m"])("closes only a departed viewer when the real reader confirms its two-footer Codex composer is empty (%s)", async body => {
    const f = fixture(); f.frames.set("c", codexTwoRowComposer(body));
    await f.follow();
    const before = [...f.panes.values()].map(p => ({ id: p.pane_id, terminal: p.terminal_id, argv: [...p.argv] }));
    await f.follow(["a", "b"]); f.advance(20000);
    const result = await f.follow(["a", "b"]);
    expect(result.opened).toEqual(["a", "b"]);
    const closes = f.calls.filter(call => call[1] === "close"); expect(closes).toHaveLength(1);
    const closed = before.find(p => p.id === closes[0]![2])!;
    expect(closed.argv.at(-1)).toBe("$c");
    for (const prior of before.filter(p => p.id !== closed.id)) {
      const current = f.panes.get(prior.id)!;
      expect({ terminal: current.terminal_id, argv: current.argv }).toEqual({ terminal: prior.terminal, argv: prior.argv });
    }
    expect(f.frames.get("c")).toEqual(codexTwoRowComposer(body));
    expect(f.calls.filter(call => call[1] === "run")).toHaveLength(4); // initial canvas + three viewer clients only
    expect(f.rpc).toHaveLength(0); // unfocused leaver: no focus transfer
  });

  it.each(["typed", "literal placeholder", "unavailable", "ambiguous"])("keeps a departed %s composer through the real reader", async kind => {
    const f = fixture();
    const frame = kind === "unavailable" ? null : codexTwoRowComposer(kind === "literal placeholder" ? "Ask Codex to do anything"
      : kind === "ambiguous" ? "\n› " : "a real draft");
    if (kind === "ambiguous" && frame) { frame.cursor.y = 7; frame.cursor.x = 4; }
    f.frames.set("c", frame);
    await f.follow(); await f.follow(["a", "b"]); f.advance(20000);
    const result = await f.follow(["a", "b"]);
    expect(result.opened).toContain("c");
    expect(result.following!.tiles.find(tile => tile.seat === "c")!.reason).toBeTruthy();
    expect(f.calls.filter(call => call[1] === "close")).toHaveLength(0);
    expect(f.frames.get("c")).toEqual(frame);
  });

  it("3→4→3 keeps one workspace, unchanged survivor identities, and uses no layout refresh", async () => {
    const f = fixture(); const first = await f.follow();
    expect(first).toMatchObject({ ok: true, opened: ["a", "b", "c"], workspaceId: "w1" });
    const before = [...f.panes.values()].map(p => [p.pane_id, p.terminal_id, p.argv]);
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: true, workspaceId: "w1", opened: ["a", "b", "c", "d"] });
    expect([...f.panes.values()].slice(0, 4).map(p => [p.pane_id, p.terminal_id, p.argv])).toEqual(before);
    await f.follow(); f.advance(4000);
    expect(await f.follow()).toMatchObject({ ok: true, opened: ["a", "b", "c"] });
    expect(f.calls.filter(c => c[0] === "workspace" && c[1] === "create")).toHaveLength(1);
    expect(f.calls.filter(c => c[1] === "close")).toHaveLength(1);
    expect(f.calls.filter(c => c[1] === "split").every(c => c.includes("--no-focus"))).toBe(true);
  });
  it("incomplete membership and failed provider reads keep the entire previous view", async () => {
    const f = fixture(); await f.follow(); const count = f.calls.length;
    const failed = await f.follow([], {}, false);
    expect(failed).toMatchObject({ ok: false, opened: ["a", "b", "c"], following: { state: "retained" } });
    expect(failed.following!.events.at(-1)).toContain("membership is incomplete");
    expect(f.calls.length).toBe(count);
    f.failReads(); expect(await f.follow([])).toMatchObject({ ok: false, opened: ["a", "b", "c"] });
    expect(f.calls.some(c => c[1] === "close")).toBe(false);
  });
  it("complete empty membership drains viewer tiles but keeps its workspace", async () => {
    const f = fixture(); await f.follow(); await f.follow([]); f.advance(16000);
    const empty = await f.follow([]);
    expect(empty).toMatchObject({ ok: true, opened: [], workspaceId: "w1", following: { state: "empty", enabled: false } });
    expect(empty.following!.events.at(-1)).toContain("Automatic following has stopped");
    expect(f.panes.size).toBe(1); expect(f.calls.filter(c => c[1] === "close")).toHaveLength(3);
  });
  it("moves focus to a surviving member before closing a focused leaver", async () => {
    const f = fixture(); await f.follow(); f.focusSeat("c"); await f.follow(["a", "b"]); f.advance(4000);
    expect((await f.follow(["a", "b"])).opened).toContain("c"); f.advance(12000);
    expect((await f.follow(["a", "b"])).opened).toEqual(["a", "b"]);
    expect(f.rpc).toEqual([{ method: "pane.focus", params: { pane_id: expect.any(String) } }]);
    expect([...f.panes.values()].find(p => p.focused)?.argv.at(-1)).toBe("$a");
  });
  it("does not confirm an old viewer when the same node has a new Core attachment", async () => {
    const f = fixture(); await f.follow(); const before = f.calls.length; f.changeTarget();
    const result = await f.follow();
    expect(result).toMatchObject({ ok: false, following: { state: "retained" }, error: expect.stringContaining("current attachment differs") });
    expect(f.calls.slice(before).some(c => ["create", "split", "run", "close"].includes(c[1]!))).toBe(false);
  });
  it("a leaver gaining focus after planning gets its reading retention before any transfer or close", async () => {
    const f = fixture(); await f.follow(); await f.follow(["a", "b"]); f.advance(4000); f.focusAfterPlanning("c");
    const held = await f.follow(["a", "b"]);
    expect(held.opened).toContain("c"); expect(held.following!.nextAt).toBe(16100);
    expect(f.rpc).toHaveLength(0); expect(f.calls.filter(c => c[1] === "close")).toHaveLength(0);
    f.advance(12000); expect((await f.follow(["a", "b"])).opened).toEqual(["a", "b"]);
    expect(f.rpc).toHaveLength(1);
  });
  it.each(["text", "unknown"] as const)("keeps a departed %s input, labels it nonparticipant, and never closes it", async input => {
    const f = fixture(); await f.follow(); f.inputs.set("c", input); await f.follow(["a", "b"]); f.advance(20000);
    const result = await f.follow(["a", "b"]);
    expect(result.opened).toContain("c"); expect(result.following!.tiles.find(t => t.seat === "c")!.reason).toBeTruthy();
    expect(f.calls.filter(c => c[1] === "close")).toHaveLength(0);
    expect(f.calls.some(c => c[1] === "report-metadata" && c.includes("c (no longer in this task)"))).toBe(true);
  });
  it("a tile label Herdr refuses on departure is said once and doesn't hold the view", async () => {
    const f = fixture(); await f.follow(); f.inputs.set("c", "text"); f.failMetadata();
    const departed = await f.follow(["a", "b"]);
    expect(departed).toMatchObject({ ok: true, opened: ["a", "b", "c"], following: { state: "following" } });
    const refused = departed.following!.events.filter(e => e.includes("Herdr didn't take its tile label"));
    expect(refused).toEqual([`c: Herdr didn't take its tile label "c (no longer in this task)" (metadata refused); the tile may show an earlier one.`]);
    const labels = f.calls.filter(c => c[1] === "report-metadata").length;
    expect((await f.follow(["a", "b"])).ok).toBe(true);
    expect(f.calls.filter(c => c[1] === "report-metadata")).toHaveLength(labels);
  });
  it("a tile label Herdr refuses on rejoin is said once, clears the departure, and later follows work", async () => {
    const f = fixture(); await f.follow(); f.inputs.set("c", "text");
    expect((await f.follow(["a", "b"])).following!.tiles.find(t => t.seat === "c")!.reason).toBeTruthy();
    f.inputs.set("c", "empty"); f.failMetadata();
    const rejoined = await f.follow();
    expect(rejoined).toMatchObject({ ok: true, opened: ["a", "b", "c"], following: { state: "following" } });
    expect(rejoined.following!.tiles.find(t => t.seat === "c")!.reason).toBeUndefined();
    expect(rejoined.following!.events.filter(e => e.includes("Herdr didn't take its tile label"))).toHaveLength(1);
    const labels = f.calls.filter(c => c[1] === "report-metadata").length;
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: true, opened: ["a", "b", "c", "d"] });
    expect(f.calls.filter(c => c[1] === "report-metadata")).toHaveLength(labels);
  });
  it("pins departed tiles, suppresses temporarily, and admits overflow after a deliberate cap increase", async () => {
    const f = fixture(); expect((await f.follow(undefined, { maxTiles: 2 })).opened).toEqual(["a", "b"]);
    expect((await f.follow(undefined, { maxTiles: 4 })).opened).toEqual(["a", "b", "c"]);
    await f.follow(["a", "b"], { pin: ["c"] }); f.advance(20000);
    expect((await f.follow(["a", "b"])).opened).toContain("c");
    expect((await f.follow(["a", "b"], { suppress: ["b"], suppressionMs: 1000 })).opened).not.toContain("b");
    f.advance(1000); expect((await f.follow(["a", "b"])).opened).toContain("b");
  });
  it.each(["text", "unknown"] as const)("suppressed current %s input keeps only the suppression-expiry deadline", async input => {
    const f = fixture(); await f.follow(); f.inputs.set("b", input);
    const hidden = await f.follow(undefined, { suppress: ["b"], suppressionMs: 120000 });
    expect(hidden.opened).toContain("b"); expect(hidden.following!.nextAt).toBe(120100);
    for (let boundary = 0; boundary < 2; boundary++) {
      f.advance(30000);
      const retained = await f.follow();
      expect(retained.opened).toContain("b"); expect(retained.following!.nextAt).toBe(120100);
    }
    f.advance(60000);
    expect((await f.follow()).following!.nextAt).toBeUndefined();
    expect(f.calls.filter(c => c[1] === "close")).toHaveLength(0);
  });
  it("a new provider terminal generation retains previous tiles and creates/closes nothing", async () => {
    const f = fixture(); await f.follow(); const count = f.calls.length;
    [...f.panes.values()][1]!.terminal_id = "restarted";
    expect(await f.follow(["a"])).toMatchObject({ ok: false, following: { state: "retained" } });
    expect(f.calls.slice(count).some(c => ["close", "split", "create", "run"].includes(c[1]!))).toBe(false);
  });
  it("reconciles a lost create response without creating another workspace", async () => {
    const f = fixture(); f.loseCreate(); expect((await f.follow()).ok).toBe(false);
    expect((await f.follow()).ok).toBe(true);
    expect(f.calls.filter(c => c[1] === "create")).toHaveLength(1);
  });
  it("reconciles a lost close response by complete absence without repeating close", async () => {
    const f = fixture(); await f.follow(); await f.follow(["a", "b"]); f.advance(16000); f.loseClose();
    expect((await f.follow(["a", "b"])).ok).toBe(false);
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: true, opened: ["a", "b"] });
    expect(f.calls.filter(c => c[1] === "close")).toHaveLength(1);
  });
  it("daemon reconstruction reuses provenance and disabling never closes viewers", async () => {
    const f = fixture(); await f.follow(); const before = f.calls.length;
    const next = f.create();
    expect(await next.follow("qitem:task", task(["a", "b", "c"]), { enabled: true }, async () => true)).toMatchObject({ ok: true, workspaceId: "w1" });
    expect(f.calls.slice(before).some(c => ["create", "run", "split"].includes(c[1]!))).toBe(false);
    const count = f.calls.length;
    expect(await next.follow("qitem:task", null, { enabled: false }, async () => false)).toMatchObject({ ok: true, following: { state: "disabled" } });
    expect(f.calls.length).toBe(count);
  });
});


describe("after a Herdr restart", () => {
  // Herdr 0.9.5 restores a workspace's panes as bare shells in new terminals, or the panes are simply gone. Either way
  // the canvas's strip isn't the one it recorded, and a re-follow must recover the view rather than keep the old one.
  it.each(["gone", "restored as new terminals"] as const)("a canvas whose strip Herdr no longer has (%s) yields to a fresh workspace, and a later member joins it", async how => {
    const f = fixture();
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: true, opened: ["a", "b"] });
    const canvas = readdirSync(f.root)[0]!;
    const before = readFileSync(path.join(f.root, canvas, "canvas.json"), "utf8");
    if (how === "gone") f.panes.clear();
    else for (const restored of f.panes.values()) { restored.terminal_id = `restarted-${restored.pane_id}`; restored.argv = ["/bin/bash"]; }

    const recovered = await f.follow(["a", "b"]);
    expect(recovered).toMatchObject({ ok: true, opened: ["a", "b"], following: { state: "following" } });
    expect(recovered.following!.events[0]).toContain("Herdr no longer has the previous workspace");
    expect(f.calls.filter(c => c[0] === "workspace" && c[1] === "create")).toHaveLength(2);
    // The old canvas is kept aside as it was, and nothing of the old workspace is closed.
    const kept = readdirSync(f.root).filter(name => name.startsWith(`${canvas}.replaced-`));
    expect(kept).toHaveLength(1);
    expect(readFileSync(path.join(f.root, kept[0]!, "canvas.json"), "utf8")).toBe(before);
    expect(f.calls.some(c => c[1] === "close")).toBe(false);
    // A member who arrives later (a handoff) joins the new workspace.
    expect(await f.follow(["a", "b", "c"])).toMatchObject({ ok: true, opened: ["a", "b", "c"] });
    expect(f.calls.filter(c => c[0] === "workspace" && c[1] === "create")).toHaveLength(2);
  });

  it("a tile reports its own attach script as its restart command when it opens: held for a terminal seat, the runtime's session report for an agent", async () => {
    const f = fixture();
    // b runs Claude Code: its script carries Herdr's detection hint, and Herdr refuses its report twice before detecting it.
    f.setTransform(view => ({ ...view, opened: view.opened.map(target => target.seat === "b" ? { ...target, runtime: "claude-code" } : target) }));
    f.refuseResume(2);
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: true, opened: ["a", "b"] });
    const tileOf = (seat: string) => [...f.panes.values()].find(p => p.argv.at(-1) === `$${seat}`)!;
    const scriptOf = (seat: string) => path.join(tileOf(seat).cwd, "attach.sh");
    expect(f.reports.filter(r => r.params.pane_id === tileOf("a").pane_id)).toEqual([{ method: "pane.report_agent", params: {
      pane_id: tileOf("a").pane_id, source: "openrig-tile", agent: "openrig-tile", state: "idle", seq: expect.any(Number), resume_argv: ["sh", scriptOf("a")] } }]);
    expect(readFileSync(scriptOf("a"), "utf8")).not.toContain("HERDR_AGENT");
    const session = { method: "pane.report_agent_session", params: { pane_id: tileOf("b").pane_id, source: "openrig", agent: "claude", resume_argv: ["sh", scriptOf("b")] } };
    expect(f.reports.filter(r => r.params.pane_id === tileOf("b").pane_id)).toEqual([session, session, session]);
    expect(readFileSync(scriptOf("b"), "utf8")).toMatch(/^exec env HERDR_AGENT=claude /);
    // Reports aren't focus requests, and a tile that's already open isn't reported again.
    expect(f.rpc).toEqual([]);
    const count = f.reports.length;
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: true });
    expect(f.reports).toHaveLength(count);
  });

  const tileIn = (f: ReturnType<typeof fixture>, seat: string) => [...f.panes.values()].find(p => p.argv.at(-1) === `$${seat}`)!;
  const held = (f: ReturnType<typeof fixture>, seat: string) => ({ method: "pane.report_agent", params: { pane_id: tileIn(f, seat).pane_id,
    source: "openrig-tile", agent: "openrig-tile", state: "idle", seq: expect.any(Number), resume_argv: ["sh", path.join(tileIn(f, seat).cwd, "attach.sh")] } });
  const savedResume = (f: ReturnType<typeof fixture>) => (JSON.parse(readFileSync(path.join(f.root, readdirSync(f.root)[0]!, "canvas.json"), "utf8")) as
    { tiles: Array<{ seat: string; resume?: boolean }> }).tiles.map(tile => [tile.seat, tile.resume ?? false]);

  it("a join an interrupted follow left half-open reports its restart command once when it's resumed, so a Herdr restart re-binds it", async () => {
    const f = fixture(); await f.follow(); let reads = 0;
    // d's viewer pane is created and saved, then the follow stops before its attach is dispatched.
    expect((await f.follow(["a", "b", "c", "d"], {}, true, async () => ++reads !== 4)).opened).toEqual(["a", "b", "c"]);
    const count = f.reports.length;
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: true, opened: ["a", "b", "c", "d"] });
    // Only d is reported (a, b and c were reported when they opened), and its viewer was still created and run once.
    expect(f.reports.slice(count)).toEqual([held(f, "d")]);
    expect(savedResume(f)).toEqual([["a", true], ["b", true], ["c", true], ["d", true]]);
    expect(f.calls.filter(c => c[1] === "split")).toHaveLength(4);
    expect(f.calls.filter(c => c[1] === "run" && !c[3]?.includes("/usr/bin/tail"))).toHaveLength(4);
    // Herdr restarts and restores every tile from its restart command: the workspace is re-bound, not replaced.
    for (const restored of f.panes.values()) {
      restored.terminal_id = `restarted-${restored.pane_id}`;
      if (restored.argv[0] === "/usr/bin/tail") restored.argv = ["/bin/bash"];
    }
    const recovered = await f.follow(["a", "b", "c", "d"]);
    expect(recovered).toMatchObject({ ok: true, opened: ["a", "b", "c", "d"], workspaceId: "w1" });
    expect(recovered.following!.events).toContain("Herdr restarted; this workspace and its tiles were found again and re-attached.");
    expect(f.calls.filter(c => c[0] === "workspace" && c[1] === "create")).toHaveLength(1);
  });

  it("a join confirmed by its lookup after a failed first inspection reports its restart command once", async () => {
    const f = fixture(); f.failProcessRead();
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: true, opened: ["a", "b"] });
    expect(f.reports).toEqual([held(f, "a"), held(f, "b")]);
    expect(savedResume(f)).toEqual([["a", true], ["b", true]]);
    expect(f.calls.filter(c => c[1] === "split")).toHaveLength(2);
    expect(f.calls.filter(c => c[1] === "run" && !c[3]?.includes("/usr/bin/tail"))).toHaveLength(2);
    const count = f.reports.length;
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: true });
    expect(f.reports).toHaveLength(count);
  });

  it("a workspace Herdr restores with every tile resumed is re-bound: one workspace, its strip restarted, and a later member joins it", async () => {
    const f = fixture();
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: true, opened: ["a", "b"] });
    // The restart: the same workspace and pane ids in new terminals; the strip a bare shell, each tile rerun from its
    // restart command and attached to its seat again.
    for (const restored of f.panes.values()) {
      restored.terminal_id = `restarted-${restored.pane_id}`;
      if (restored.argv[0] === "/usr/bin/tail") restored.argv = ["/bin/bash"];
    }
    const recovered = await f.follow(["a", "b"]);
    expect(recovered).toMatchObject({ ok: true, opened: ["a", "b"], workspaceId: "w1", following: { state: "following" } });
    expect(recovered.following!.events).toContain("Herdr restarted; this workspace and its tiles were found again and re-attached.");
    expect(f.calls.filter(c => c[0] === "workspace" && c[1] === "create")).toHaveLength(1);
    expect(f.calls.filter(c => c[1] === "run" && c[3]?.includes("/usr/bin/tail"))).toHaveLength(2);
    expect(readdirSync(f.root).some(name => name.includes(".replaced-"))).toBe(false);
    expect(await f.follow(["a", "b", "c"])).toMatchObject({ ok: true, opened: ["a", "b", "c"] });
    expect(f.calls.filter(c => c[0] === "workspace" && c[1] === "create")).toHaveLength(1);
    expect(f.calls.some(c => c[1] === "close")).toBe(false);
  });

  it("a strip read that fails while Herdr still lists the strip keeps the previous view", async () => {
    const f = fixture();
    expect(await f.follow(["a", "b"])).toMatchObject({ ok: true });
    const strip = [...f.panes.values()].find(p => p.cwd.endsWith("/strip"))!;
    f.failGet(strip.pane_id); const count = f.calls.length;
    expect(await f.follow(["a", "b", "c"])).toMatchObject({ ok: false, opened: ["a", "b"], following: { state: "retained" } });
    expect(f.calls.slice(count).some(c => ["create", "run", "split", "close"].includes(c[1]!))).toBe(false);
    expect(readdirSync(f.root)).toHaveLength(1);
  });
});

describe("slice follower policy", () => {
  it("defaults a new scoped workspace to four tiles, allows an override, and keeps qitem eight", async () => {
    const f = fixture();
    const scope = task(["a", "b", "c"]); scope.task = { ...scope.task!, kind: "slice", id: "example" }; delete scope.task.qitemId;
    const provider = f.create();
    const first = await provider.follow("slice:example", scope, { enabled: true }, async () => true);
    expect(first.following?.maxTiles).toBe(4);
    const ids = [...f.panes.values()].map(pane => [pane.pane_id, pane.terminal_id]);
    const next = await provider.follow("slice:example", scope, { enabled: true, maxTiles: 6 }, async () => true);
    expect(next.following?.maxTiles).toBe(6);
    expect([...f.panes.values()].map(pane => [pane.pane_id, pane.terminal_id])).toEqual(ids);
    const qitem = await f.follow(); expect(qitem.following?.maxTiles).toBe(8);
  });
});


function scopeCoreFixture(kind: "qitem" | "slice" | "mission", protocol = 22, loseSnapshotReply = false, incompleteSnapshot = false) {
  const f = fixture("darwin", { protocol }), component = f.create();
  const snapshots: ComposedView[] = [];
  let failed = false, taskReads = 0;
  const callbacks = new Set<Parameters<EventBus["subscribe"]>[0]>();
  const snapshot = () => ({ task: { kind, id: "empty", ...(kind === "qitem" ? { qitemId: "empty" } : {}),
    name: "Empty work", complete: !(incompleteSnapshot && ++taskReads > 1), issues: [], members: [] }, members: [] });
  const service = new TerminalService({ followingStatePath: path.join(roots.at(-1)!, "core-selectors.json"),
    eventBus: { subscribe: callback => { callbacks.add(callback); return () => { callbacks.delete(callback); }; } },
    resolveProvider: () => ({ name: "herdr", status: async () => ({ provider: "herdr", available: true, capabilities: {} }),
      liveness: async () => ({ alive: true }), openView: async view => {
        if (protocol === 22) throw new Error("No whole-view relayout");
        snapshots.push(view);
        if (loseSnapshotReply) throw new Error("Lost snapshot reply");
        return { provider: "herdr", ok: true, opened: [], absent: [], degraded: [], pages: 0 };
      },
      followView: component.follow.bind(component) }),
    viewsStore: { list: () => [], get: () => null }, listRigSeats: () => null, listPodSeats: () => null,
    listRigNames: () => [], resolveHost: () => null, hasSession: () => true,
    resolveTaskView: snapshot, resolveScopeView: () => failed ? { code: "scope_not_found", error: "Slice was renamed; reopen the view under its current key." } : snapshot() });
  return { ...f, service, snapshots, selector: `${kind}:empty`, fail: () => {
    failed = true; for (const callback of callbacks) callback({ type: "queue.updated" } as Parameters<typeof callback>[0]);
  } };
}
it("retires following before a snapshot with an uncertain reply", async () => {
  const f = scopeCoreFixture("slice", 23, true);
  try {
    await expect(f.service.followView({ view: f.selector, provider: "herdr", enabled: true })).rejects.toThrow("Lost snapshot reply");
    expect((await f.service.status()).following).toEqual([]);
    f.fail(); await new Promise(resolve => setTimeout(resolve, 150));
    expect(f.snapshots).toHaveLength(1);
  } finally { await f.service.stop(); }
});
it("opens an unsupported initial follower as a labelled snapshot and stops following", async () => {
  const f = scopeCoreFixture("slice", 23);
  try {
    const result = await f.service.followView({ view: f.selector, provider: "herdr", enabled: true });
    expect(result).toMatchObject({ ok: true, viewDescriptor: { kind: "fixed" }, following: { enabled: false, state: "disabled" } });
    expect(result.notes?.join(" ")).toContain("Snapshot");
    expect(f.snapshots).toHaveLength(1); expect(f.snapshots[0]?.spaceLabel).toContain("Snapshot");
    expect((await f.service.status()).following).toEqual([]);
  } finally { await f.service.stop(); }
});
it("explains why an unsupported follower did not open a snapshot after membership became incomplete", async () => {
  const f = scopeCoreFixture("qitem", 23, false, true);
  try {
    const result = await f.service.followView({ view: f.selector, provider: "herdr", enabled: true });
    expect(result).toMatchObject({ ok: false, code: "follow_unsupported", following: { enabled: false } });
    expect(result.error).toContain("No snapshot opened: task membership is incomplete");
    expect(f.snapshots).toHaveLength(0);
    expect((await f.service.status()).following).toEqual([]);
  } finally { await f.service.stop(); }
});
it.each(["slice", "qitem"] as const)("reports a real empty %s provider result consistently through Core", async kind => {
  const f = scopeCoreFixture(kind);
  try {
    const result = await f.service.followView({ view: f.selector, provider: "herdr", enabled: true });
    expect(result).toMatchObject({ ok: true, following: { state: "empty", enabled: kind === "slice" },
      viewDescriptor: { kind: kind === "slice" ? "following" : "fixed" } });
    expect(result.following?.events.join(" ")).toContain(kind === "slice" ? "waiting for" : "stopped");
    const current = await f.service.status(); expect(current.following).toHaveLength(kind === "slice" ? 1 : 0);
  } finally { await f.service.stop(); }
});
it("preserves the resolver's renamed-slice explanation in the real provider notice", async () => {
  const f = scopeCoreFixture("slice");
  try {
    await f.service.followView({ view: f.selector, provider: "herdr", enabled: true }); f.fail();
    await expect.poll(async () => (await f.service.status()).following?.[0]?.status?.events.join(" ")).toContain("reopen the view under its current key");
    expect((await f.service.status()).following?.[0]?.enabled).toBe(true);
    expect(f.calls.some(call => call[1] === "close")).toBe(false);
  } finally { await f.service.stop(); }
});


it("keeps a real empty mission workspace enabled through Core with a mission waiting notice", async () => {
  const f = scopeCoreFixture("mission");
  try {
    const result = await f.service.followView({ view: f.selector, provider: "herdr", enabled: true });
    expect(result).toMatchObject({ ok: true, following: { state: "empty", enabled: true, maxTiles: 4 }, viewDescriptor: { kind: "following" } });
    expect(result.following?.events.join(" ")).toContain("following this mission");
    expect((await f.service.status()).following).toHaveLength(1);
  } finally { await f.service.stop(); }
});

describe("follow views kept from an earlier release", () => {
  const quote = (s: string) => "'" + s.replace(/'/g, "'\"'\"'") + "'";
  it.each([["0.7.10", tileAttachArgv0710], ["0.7.9", tileAttachArgv079], ["0.7.8", tileAttachArgv078]] as const)(
    "a kept %s follow view names the explicit reopen step", async (_, make) => {
      const f = fixture(); expect(await f.follow()).toMatchObject({ ok: true, opened: ["a", "b", "c"] });
      // Rewrite the saved canvas and the viewer journal as that release left them.
      const earlier = (seat: string) => make("/usr/bin/tmux", ["-S", "/tmp/follow-seats.sock"], seat, false);
      const canvasFile = path.join(path.dirname(path.dirname(f.journal())), "canvas.json");
      const canvas = JSON.parse(readFileSync(canvasFile, "utf8"));
      for (const tile of canvas.tiles) { tile.target.attachArgv = earlier(tile.seat); tile.target.paneCommand = tile.target.attachArgv.map(quote).join(" "); }
      writeFileSync(canvasFile, JSON.stringify(canvas));
      const journal = JSON.parse(readFileSync(f.journal(), "utf8"));
      for (const [id, entry] of Object.entries<{ argv: string[]; command: string }>(journal.entries)) {
        entry.argv = earlier(JSON.parse(id)[1]); entry.command = entry.argv.map(quote).join(" ");
      }
      writeFileSync(f.journal(), JSON.stringify(journal));

      const before = f.calls.length;
      expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: false, following: { state: "retained" }, error: expect.stringContaining("Close only the owned Herdr viewer pane") });
      expect(f.calls.slice(before).some(c => ["create", "split", "run", "close"].includes(c[1]!))).toBe(false);
      expect(JSON.parse(readFileSync(canvasFile, "utf8")).tiles.map((t: { target: unknown }) => t.target)).toEqual(canvas.tiles.map((t: { target: unknown }) => t.target));
      // Closing the owned viewer and reopening is explicit; no live-client migration claim.

    });

  it.each([
    ["0.7.10 sizing", (seat: string) => tileAttachArgv0710("/usr/bin/tmux", ["-S", "/tmp/follow-seats.sock"], seat, false)],
    // 0.7.23's pinned tile, before its script gave the size back itself: still OpenRig's own, so it gets the same step.
    ["0.7.23 pinned", (seat: string) => pinnedTileAttachArgv0723("/usr/bin/tmux", ["-S", "/tmp/follow-seats.sock"], seat)],
    // 0.7.24's pinned tile, before its script waited at start for a missing seat session.
    ["0.7.24 pinned", (seat: string) => pinnedTileAttachArgv0724("/usr/bin/tmux", ["-S", "/tmp/follow-seats.sock"], seat)],
    ["0.7.26 pinned", (seat: string) => pinnedTileAttachArgv0726("/usr/bin/tmux", ["-S", "/tmp/follow-seats.sock"], seat)],
  ] as const)("with Herdr's pinned tiles, a kept %s follow view is kept and names the explicit reopen step", async (_label, earlier) => {
    const f = fixture();
    f.setTransform(view => ({ ...view, opened: view.opened.map(p => {
      const attachArgv = pinnedTileAttachArgv(p.attachArgv![5]!, p.attachArgv!.slice(6), p.attachArgv![4]!);
      return { ...p, attachArgv, paneCommand: attachArgv.map(quote).join(" ") };
    }) }));
    expect(await f.follow()).toMatchObject({ ok: true, opened: ["a", "b", "c"] });
    const canvasFile = path.join(path.dirname(path.dirname(f.journal())), "canvas.json");
    const canvas = JSON.parse(readFileSync(canvasFile, "utf8"));
    for (const tile of canvas.tiles) { tile.target.attachArgv = earlier(tile.seat); tile.target.paneCommand = tile.target.attachArgv.map(quote).join(" "); }
    writeFileSync(canvasFile, JSON.stringify(canvas));
    const journal = JSON.parse(readFileSync(f.journal(), "utf8"));
    for (const [id, entry] of Object.entries<{ argv: string[]; command: string }>(journal.entries)) {
      entry.argv = earlier(JSON.parse(id)[1]); entry.command = entry.argv.map(quote).join(" ");
    }
    writeFileSync(f.journal(), JSON.stringify(journal));
    const before = f.calls.length;
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: false, following: { state: "retained" }, error: expect.stringContaining("Close only the owned Herdr viewer pane") });
    expect(f.calls.slice(before).some(c => ["create", "split", "run", "close"].includes(c[1]!))).toBe(false);
  });

  it("holds a kept follow view whose tile script only shares a tile script's opening, and leaves its saved tiles", async () => {
    const f = fixture(); expect(await f.follow()).toMatchObject({ ok: true, opened: ["a", "b", "c"] });
    const canvasFile = path.join(path.dirname(path.dirname(f.journal())), "canvas.json");
    const canvas = JSON.parse(readFileSync(canvasFile, "utf8"));
    const tile = canvas.tiles[0];
    tile.target.attachArgv[2] = 'target=$1; shift; printf "%s\\n" "custom viewer";';
    tile.target.paneCommand = tile.target.attachArgv.map(quote).join(" ");
    writeFileSync(canvasFile, JSON.stringify(canvas));
    const before = f.calls.length;
    expect(await f.follow(["a", "b", "c", "d"])).toMatchObject({ ok: false, following: { state: "retained" }, error: expect.stringContaining("current attachment differs") });
    expect(f.calls.slice(before).some(c => ["create", "split", "run", "close"].includes(c[1]!))).toBe(false);
    expect(JSON.parse(readFileSync(canvasFile, "utf8")).tiles[0].target).toEqual(tile.target);
  });
});
