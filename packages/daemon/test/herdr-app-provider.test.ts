import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { readProcessTable } from "../src/domain/process-table.js";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HERDR_APP_GATE_EXPIRED_REASON, HERDR_APP_GATE_UNKNOWN_REASON, HERDR_APP_UNVERIFIED_REASON, HerdrAppProvider, UNKNOWN_START_TTL_MS, readOnlyTile, viewerArgv } from "../src/domain/terminal/herdr-app-provider.js";
import { tileAttachArgv } from "../src/domain/terminal/tile-attach.js";
import { HerdrAppClientFiles } from "../src/domain/terminal/herdr-app-state.js";
import { describeModInstall, installRigMods } from "../src/domain/terminal/herdr-app-install.js";
import { referencedTerminals, type LayoutNode } from "../src/domain/terminal/herdr-app-layout.js";
import type { AppReply, HcResult, HcRunner } from "../src/domain/terminal/herdr-app-transport.js";
import type { ComposedPane, ComposedView } from "../src/domain/terminal/terminal-provider.js";

// A late gate write: `after` runs once a gate file (`<nonce>.shown`) is written and before the write returns to the
// provider, so the file is there for a cell to see while the provider hasn't resumed yet. Other writes are untouched.
const gateWrites = vi.hoisted(() => ({ after: null as null | ((path: string) => Promise<void>) }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    writeFile: async (...args: Parameters<typeof real.writeFile>) => {
      await real.writeFile(...args);
      const path = String(args[0]);
      if (gateWrites.after && path.endsWith(".shown")) await gateWrites.after(path);
    },
  };
});

const BASE: LayoutNode = { id: "root", type: "row", children: [
  { id: "sidebar", type: "block", size: { px: 260 }, content: { mod: "workspace-chrome" } },
  { id: "tabs", type: "block", size: { weight: 1 }, content: { tab: "active" } },
] };

const pane = (seat: string, readOnly = false): ComposedPane => ({
  seat, label: `${seat.split("@")[0]} · S1`, runtime: "claude-code", readOnly,
  paneCommand: `tmux attach -t '${seat}'`,
  // The view's own tile for the seat, as the composer makes it.
  attachArgv: tileAttachArgv("/usr/bin/tmux", ["-L", "openrig"], seat, readOnly),
});
const composed = (panes: ComposedPane[]): ComposedView => ({
  id: "rig:demo", opened: panes, absent: [], degraded: [], pages: [panes], viewDescriptor: { kind: "fixed", name: "demo" },
});

/** The resume file a viewer's argv runs (`/bin/sh -c 'exec /bin/sh "$1"' … <file>`): its last word. */
const resumeFileOf = (argv: readonly string[]) => argv[argv.length - 1]!;
/** The viewer program a resume file runs: its `exec` command, unquoted. It's the file's last command, and a quoted word
 *  can hold a newline, so it runs to the end of the file. */
function programOf(t: { argv: readonly string[] }): string[] {
  const text = readFileSync(resumeFileOf(t.argv), "utf8");
  const line = text.slice(text.indexOf("\nexec ") + "\nexec ".length).replace(/\n$/, "");
  const words: string[] = [];
  let word = "";
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") { words.push(word); word = ""; continue; }
    if (line.startsWith(`"'"`, i)) { word += "'"; i += 2; continue; }
    const end = line.indexOf("'", i + 1);
    if (end < 0) throw new Error(`unterminated quote in ${resumeFileOf(t.argv)}`);
    word += line.slice(i + 1, end);
    i = end;
  }
  return [...words, word];
}
/** A shell herdr-core runs in a recovered terminal, and reports as its argv whatever it ran (herdr-core 0.1.23 kept.rs). */
const CORE_SHELL = ["/bin/bash", "-l"];
/** The command line the OS shows for a viewer's process: its resume file's program, which runs as the terminal's own
 *  process (herdr-core's resume launch and the file both exec into it). */
const viewerCommand = (argv: readonly string[]) => programOf({ argv }).join(" ");
/** The command a resume file reports as its OSC 7577 resume record, or null without a file. */
function recordOf(argv: readonly string[]): string[] | null {
  if (!existsSync(resumeFileOf(argv))) return null;
  const encoded = /:argv=([A-Za-z0-9+/=,]+)"/.exec(readFileSync(resumeFileOf(argv), "utf8"))![1]!;
  return encoded.split(",").map((b) => Buffer.from(b, "base64").toString("utf8"));
}

/** A simulated herdr-app window and herdr-core, with one event log for ordering. */
class World {
  log: string[] = [];
  layout = "main";
  /** The strip renders new writes (the app's watcher applied them). */
  applies = true;
  statusKind: AppReply["kind"] = "ok";
  terminals = new Map<string, { state: string; argv: string[]; labels: Record<string, string>; keep?: boolean; pid?: number; resumeArgv?: string[] }>();
  nextPid = 50_000;
  /** The OS process table: each live process's command line, by pid. "unknown": the table can't be read. */
  processes = new Map<number, string>();
  processTable: "ok" | "unknown" = "ok";
  /** Resumes herdr-core has started that haven't reached the viewer yet: the pid shows a login shell until then. */
  slowResumes = new Map<number, string>();
  next = 10;
  failRun = new Set<number>();
  failRunKind = "invalid_params";
  timeoutRun = new Set<number>();
  lateQueue: Array<(labelOverrides?: Record<string, string>) => string> = [];
  runs = 0;
  /** Each viewer start's --cwd, in order. */
  cwds: string[] = [];
  clock = new Date("2026-11-07T00:00:00.000Z");
  ack: { revision: string; terminals: string[] } | null = null;
  /** Terminals the strip keeps listing even after a write removed them (an acknowledgement that must be rejected). */
  stillShown: string[] = [];
  /** Core can't be asked: `hc get` times out (exit -1), as in a core hiccup during an event burst. */
  coreDown = false;
  /** Runs after each viewer start (to change the world mid-open). */
  onRun: (() => void) | null = null;
  constructor(readonly home: string) {}

  /** herdr-core restarts (`hc server stop`, then start), as 0.1.23 does: a terminal started without --keep is gone. A
   *  kept one comes back at its address with its shell as its reported argv either way; it runs its resume record's
   *  command (here: the resume file, which writes its pid) when it reported one, else a plain shell with a new pid. */
  restart(opts: { slow?: boolean } = {}) {
    for (const [address, t] of this.terminals) {
      if (t.state !== "live") continue;
      if (t.pid !== undefined) this.processes.delete(t.pid);
      if (!t.keep) { this.terminals.delete(address); continue; }
      const record = t.resumeArgv ? recordOf(t.resumeArgv) : null;
      t.argv = CORE_SHELL;
      // hc publishes the new pid at spawn, while its login shell is still on its way to the resume file.
      t.pid = this.nextPid++;
      if (!record) this.processes.set(t.pid, CORE_SHELL.join(" "));
      else if (opts.slow) { this.processes.set(t.pid, CORE_SHELL.join(" ")); this.slowResumes.set(t.pid, viewerCommand(record)); }
      else this.processes.set(t.pid, viewerCommand(record));
    }
    this.log.push("core:restart");
  }
  /** The slow resumes reach the viewer: each pid now shows its viewer's command. */
  finishResumes() {
    for (const [pid, command] of this.slowResumes) this.processes.set(pid, command);
    this.slowResumes.clear();
  }

  /** What the rig-strip would record if it rendered the current file now. */
  render(files: HerdrAppClientFiles) {
    if (this.layout !== "rig" || !this.applies || !existsSync(files.rigPath)) return;
    const tree = JSON.parse(readFileSync(files.rigPath, "utf8")) as LayoutNode;
    const find = (n: LayoutNode): LayoutNode | null => n.id === "rig-work" ? n : (n.children ?? []).map(find).find(Boolean) ?? null;
    const revision = (find(tree)?.header as { content: { props: { revision: string } } }).content.props.revision;
    this.ack = { revision, terminals: [...referencedTerminals(tree), ...this.stillShown] };
  }

  app(files: HerdrAppClientFiles) {
    const reply = (value: unknown): AppReply => this.statusKind === "ok" ? { kind: "ok", value }
      : this.statusKind === "unknown" ? { kind: "unknown", reason: "no reply" } : { kind: "unavailable", reason: "no window" };
    return {
      status: async () => { this.log.push("status"); return reply({ layout: this.layout }); },
      commands: async () => reply([{ name: "layout.select" }, { name: "layout.switch" }, { name: "pane.focus" }]),
      ls: async () => reply({ spaces: [] }),
      do: async (command: string, args: Record<string, unknown> | null) => {
        this.log.push(`do:${command}:${JSON.stringify(args)}`);
        if (command === "layout.switch") { this.layout = String(args?.name); this.render(files); }
        return reply({ ok: true });
      },
    };
  }

  hc = async (args: string[]): Promise<HcResult> => {
    const [verb] = args;
    if (verb === "run") {
      this.runs++;
      this.cwds.push(args[args.indexOf("--cwd") + 1]!);
      if (this.failRun.has(this.runs)) {
        this.log.push("run:failed");
        return { exit: 1, json: null, stdout: "", error: { kind: this.failRunKind, message: "spawn failed" } };
      }
      const sep = args.indexOf("--");
      const argv = args.slice(sep + 1);
      const labels = Object.fromEntries(args.flatMap((a, i) => a === "--label" ? [args[i + 1]!.split("=") as [string, string]] : []));
      if (this.timeoutRun.has(this.runs)) {
        this.log.push("run:timeout");
        this.lateQueue.push((overrides = {}) => {
          const address = `t${this.next++}`;
          this.terminals.set(address, { state: "live", argv, labels: { ...labels, ...overrides } });
          this.log.push(`run:late:${address}`);
          return address;
        });
        return { exit: -1, json: null, stdout: "", error: { message: "hc timed out" } };
      }
      const address = `t${this.next++}`;
      const keep = args.includes("--keep");
      const pid = this.nextPid++;
      // A kept viewer's process runs its resume file's program; any other runs its argv.
      this.processes.set(pid, keep ? viewerCommand(argv) : argv.join(" "));
      this.terminals.set(address, { state: "live", argv, labels, keep, pid, ...(keep ? { resumeArgv: argv } : {}) });
      this.log.push(`run:${address}`);
      this.onRun?.();
      return { exit: 0, json: { address, state: "live" }, stdout: "" };
    }
    if (verb === "get") {
      if (this.coreDown) return { exit: -1, json: null, stdout: "", error: { message: "timed out" } };
      const t = this.terminals.get(args[2]!);
      if (!t) return { exit: 3, json: null, stdout: "", error: { kind: "not_found" } };
      return { exit: 0, json: { address: args[2], ...t, pid: t.pid ?? 4000, foreground: { pid: t.pid ?? 4000 } }, stdout: "" };
    }
    if (verb === "kill") { this.terminals.get(args[1]!)!.state = "finished"; this.log.push(`kill:${args[1]}`); return { exit: 0, json: null, stdout: "" }; }
    if (verb === "ls") {
      if (this.coreDown) return { exit: -1, json: null, stdout: "", error: { message: "timed out" } };
      const wanted = args.flatMap((a, i) => a === "--label" ? [args[i + 1]!.split("=") as [string, string]] : []);
      const terminals = [...this.terminals.entries()]
        .filter(([, t]) => t.state === "live" && wanted.every(([k, v]) => t.labels[k] === v))
        .map(([address, t]) => ({ address, ...t }));
      return { exit: 0, json: { terminals }, stdout: "" };
    }
    return { exit: 2, json: null, stdout: "" };
  };
}

let home: string;
let world: World;
let files: HerdrAppClientFiles;
let provider: HerdrAppProvider;

function makeProvider(opts: { ackTimeoutMs?: number; gateWindowMs?: number; gatePollMs?: number; hostname?: string; core?: { session: string; socket?: string }; ensureMods?: () => Promise<{ ok: true; notes?: string[] } | { ok: false; error: string }> } = {}) {
  files = new HerdrAppClientFiles(join(home, "app"), join(home, "journal"));
  const realWrite = files.writeRig.bind(files);
  files.writeRig = async (tree) => {
    const find = (n: LayoutNode): LayoutNode | null => n.id === "rig-work" ? n : (n.children ?? []).map(find).find(Boolean) ?? null;
    world.log.push(`write:${referencedTerminals(tree).join(",")}`);
    const sha = await realWrite(tree);
    void find;
    world.render(files);
    return sha;
  };
  const realSave = files.save.bind(files);
  files.save = async (state) => { world.log.push("journal"); return realSave(state); };
  files.readAck = async () => world.ack;
  let n = 0;
  const hc: HcRunner = Object.assign((args: string[]) => world.hc(args), opts.core ? { core: opts.core } : {});
  provider = new HerdrAppProvider({
    files, app: world.app(files) as never, hc, daemonInstance: "inst1", viewerCwd: join(home, "viewers"),
    ensureMods: opts.ensureMods ?? (async () => ({ ok: true })), ackTimeoutMs: opts.ackTimeoutMs ?? 300, nonce: () => `n${++n}`, now: () => world.clock,
    processCommand: async (pid: number) => world.processTable === "unknown" ? "unknown" as const : world.processes.get(pid) ?? null,
    ...(opts.hostname ? { hostname: () => opts.hostname! } : {}),
    gatePollMs: opts.gatePollMs ?? 20, ...(opts.gateWindowMs !== undefined ? { gateWindowMs: opts.gateWindowMs } : {}),
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "herdr-app-provider-"));
  mkdirSync(join(home, "app", "layouts"), { recursive: true });
  writeFileSync(join(home, "app", "layouts", "main.json"), JSON.stringify(BASE));
  world = new World(home);
  // OpenRig's own viewers folder, where gate files go (ownWork creates it in the daemon).
  mkdirSync(join(home, "viewers"), { recursive: true });
  makeProvider();
});
afterEach(() => { gateWrites.after = null; provider?.stop(); rmSync(home, { recursive: true, force: true }); });

describe("HerdrAppProvider.openView", () => {
  it("journals first, starts each viewer kept from its resume file with labels (an interactive one gated, a read-only one as composed), writes once, then reveals and opens the gate", async () => {
    const build = pane("dev.build@demo");
    const qa = pane("dev.qa@demo", true);
    const result = await provider.openView(composed([build, qa]));
    expect(result).toMatchObject({ ok: true, provider: "herdr-app", opened: ["dev.build@demo", "dev.qa@demo"], pages: 1, space: { label: "demo" } });
    const firstRun = world.log.findIndex((e) => e.startsWith("run:"));
    expect(world.log.slice(0, firstRun)).toContain("journal");
    expect(world.log.filter((e) => e.startsWith("write:"))).toEqual(["write:t10,t11"]);
    const t = world.terminals.get("t10")!;
    expect(t.labels).toMatchObject({ "openrig.daemon": "inst1", "openrig.role": "viewer", "openrig.op": "n2", "openrig.seat": "dev.build@demo" });
    // Kept: hc runs the viewer's resume file, which names that same command as its resume record.
    expect(t.keep).toBe(true);
    expect(t.argv).toEqual(["/bin/sh", "-c", 'exec /bin/sh "$1"', "openrig-viewer", join(home, "tiles", "n2.sh")]);
    expect(recordOf(t.argv)).toEqual(t.argv);
    // The interactive viewer: its gate file, the same seat's read-only tile, then the view's writable tile, unchanged.
    const gate = join(home, "viewers", "n2.shown");
    const program = programOf(t);
    expect(program.slice(0, 9)).toEqual(["/bin/sh", "-c", expect.stringContaining("tail -f /dev/null"), "openrig-viewer", "n2", gate,
      expect.stringMatching(/^\d+$/), "herdr-app did not show this view within 10 minutes of its open, so this cell takes no input. Reopen it with: rig terminal open rig:demo --provider herdr-app",
      tileAttachArgv("/usr/bin/tmux", ["-L", "openrig"], "dev.build@demo", true)[2]]);
    expect(Number(program[6])).toBeGreaterThan(Math.floor(Date.now() / 1000) + 9 * 60);
    expect(program.slice(9)).toEqual(build.attachArgv);
    // The read-only viewer runs its read-only tile as composed, with no gate.
    expect(programOf(world.terminals.get("t11")!).slice(3, 5)).toEqual(["openrig-viewer", "n3"]);
    expect(programOf(world.terminals.get("t11")!).slice(5)).toEqual(qa.attachArgv);
    // Reveal order: switch to the Rig layout, then select the view once the app shows the write. Nothing else.
    const sw = world.log.findIndex((e) => e.startsWith("do:layout.switch"));
    const sel = world.log.findIndex((e) => e.startsWith(`do:layout.select:{"stack":"rig-work","child":"${result.space!.id}"}`));
    expect(sw).toBeGreaterThan(world.log.indexOf("write:t10,t11"));
    expect(sel).toBeGreaterThan(sw);
    expect(result.notes ?? []).toEqual([]);
    // The app showed the write, so the interactive viewer's gate is open and journalled; the read-only one has none.
    expect(existsSync(gate)).toBe(true);
    expect(existsSync(join(home, "viewers", "n3.shown"))).toBe(false);
    expect((await files.load()).views[0]!.viewers.map((v) => [v.seat, v.readOnly, v.gate, v.gateUntil])).toEqual([
      ["dev.build@demo", false, "open", undefined], ["dev.qa@demo", true, undefined, undefined]]);
  });

  describe("the reveal gate: an interactive viewer takes input only once the app shows it", () => {
    const gateOf = (nonce: string) => join(home, "viewers", `${nonce}.shown`);
    const viewers = async () => (await files.load()).views.flatMap((v) => v.viewers);
    const waitFor = async (check: () => boolean, ms = 3_000) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await new Promise((r) => setTimeout(r, 10)); };

    it("a view the app shows only after the open's wait opens its gate then, without selecting it", async () => {
      world.applies = false;
      const result = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo", true)]));
      expect(result.notes?.join(" ")).toContain("its interactive cells take no input until it does");
      await new Promise((r) => setTimeout(r, 100));
      expect(existsSync(gateOf("n2"))).toBe(false); // not shown yet: closed
      expect((await viewers()).map((v) => v.gate)).toEqual(["pending", undefined]);
      // The cell's own deadline is the journal's, rounded up to a whole second, so the cell never gives up first.
      const journalled = Date.parse((await viewers())[0]!.gateUntil!) / 1000;
      expect(Number(programOf(world.terminals.get("t10")!)[6])).toBe(Math.ceil(journalled));
      expect(Number(programOf(world.terminals.get("t10")!)[6])).toBeGreaterThanOrEqual(journalled);
      expect(result.notes?.join(" ")).toContain("OpenRig waits 10 minutes; after that each cell says so, and the view has to be opened again");
      world.applies = true;
      world.render(files);
      await waitFor(() => existsSync(gateOf("n2")));
      expect(existsSync(gateOf("n2"))).toBe(true);
      for (let i = 0; i < 100 && (await viewers())[0]!.gate !== "open"; i++) await new Promise((r) => setTimeout(r, 10));
      expect((await viewers()).map((v) => v.gate)).toEqual(["open", undefined]);
      expect(existsSync(gateOf("n3"))).toBe(false);
      expect(world.log.some((e) => e.startsWith("do:layout.select"))).toBe(false);
    });

    it("an acknowledged open whose gate can't be written at first (its viewers folder is missing) keeps it pending and opens it on a retry", async () => {
      rmSync(join(home, "viewers"), { recursive: true, force: true });
      await provider.openView(composed([pane("dev.build@demo")]));
      expect((await viewers())[0]).toMatchObject({ gate: "pending", gateUntil: expect.any(String) });
      mkdirSync(join(home, "viewers"));
      await waitFor(() => existsSync(gateOf("n2")));
      expect(existsSync(gateOf("n2"))).toBe(true);
      for (let i = 0; i < 100 && (await viewers())[0]!.gate !== "open"; i++) await new Promise((r) => setTimeout(r, 10));
      expect((await viewers())[0]!.gate).toBe("open");
      expect(world.runs).toBe(1); // nothing started again
    });

    it("a late acknowledgement whose first gate attempt fails is tried again and opens", async () => {
      world.applies = false;
      await provider.openView(composed([pane("dev.build@demo")]));
      rmSync(join(home, "viewers"), { recursive: true, force: true });
      world.applies = true;
      world.render(files);
      await new Promise((r) => setTimeout(r, 150)); // shown, but the write keeps failing
      expect((await viewers())[0]!.gate).toBe("pending");
      mkdirSync(join(home, "viewers"));
      await waitFor(() => existsSync(gateOf("n2")));
      expect(existsSync(gateOf("n2"))).toBe(true);
    });

    it("the gate opens on the acknowledged reveal whatever the tile's tmux client is doing: OpenRig never looks for or switches a client", async () => {
      // The provider has no tmux runner at all now; the gate is a file only this viewer reads.
      await provider.openView(composed([pane("dev.build@demo")]));
      expect(existsSync(gateOf("n2"))).toBe(true);
      expect(world.log.some((e) => e.startsWith("tmux:"))).toBe(false);
    });

    it("stops waiting at its deadline, and stays closed", async () => {
      makeProvider({ gateWindowMs: 50 });
      world.applies = false;
      await provider.openView(composed([pane("dev.build@demo")]));
      await new Promise((r) => setTimeout(r, 150));
      world.applies = true;
      world.render(files);
      await new Promise((r) => setTimeout(r, 100));
      expect(existsSync(gateOf("n2"))).toBe(false);
      expect((await viewers())[0]!.gate).toBe("pending");
    });

    it("opens only the gates of viewers the app shows: never a read-only or remote viewer's, never another viewer's", async () => {
      world.applies = false;
      const remote: ComposedPane = { seat: "dev.remote@demo", label: "dev.remote · S1", runtime: "claude-code", readOnly: false, paneCommand: "ssh -t box2 'tmux attach -t =dev.remote@demo'" };
      await provider.openView(composed([pane("dev.build@demo"), pane("dev.ops@demo"), pane("dev.qa@demo", true), remote]));
      expect((await viewers()).map((v) => [v.seat, v.gate])).toEqual([
        ["dev.build@demo", "pending"], ["dev.ops@demo", "pending"], ["dev.qa@demo", undefined], ["dev.remote@demo", undefined]]);
      // An acknowledgement that lists only dev.build's terminal (t10).
      world.ack = { revision: "r-other", terminals: ["t10"] };
      await waitFor(() => existsSync(gateOf("n2")));
      await new Promise((r) => setTimeout(r, 100));
      expect(existsSync(gateOf("n2"))).toBe(true);
      expect(["n3", "n4", "n5"].map((n) => existsSync(gateOf(n)))).toEqual([false, false, false]);
    });

    it("a cell already followed isn't followed twice (a resume while its follower runs adds no second one)", async () => {
      world.applies = false;
      let reads = 0;
      makeProvider({ gatePollMs: 100 });
      files.readAck = async () => { reads++; return world.ack; };
      await provider.openView(composed([pane("dev.build@demo")]));
      expect(await provider.resumePendingGates()).toEqual([(await viewers())[0]!.cellId]);
      await provider.resumePendingGates();
      await provider.resumePendingGates();
      const before = reads;
      await new Promise((r) => setTimeout(r, 1_000));
      // One follower reads about every 100 ms; four would read about four times as often.
      expect(reads - before).toBeGreaterThanOrEqual(4);
      expect(reads - before).toBeLessThanOrEqual(13);
    }, 10_000);

    it("an interactive viewer never runs the writable tile without its gate: an unknown tile shape or a missing gate fails closed", async () => {
      const composedTile = pane("dev.build@demo").attachArgv!;
      // The composer's real tile gives the same seat's read-only tile.
      expect(readOnlyTile(composedTile)).toEqual(tileAttachArgv("/usr/bin/tmux", ["-L", "openrig"], "dev.build@demo", true));
      const bound = tileAttachArgv("/usr/bin/tmux", ["-L", "openrig"], "dev.build@demo", false, 30, 30, "intended-node");
      expect(readOnlyTile(bound)).toEqual(tileAttachArgv("/usr/bin/tmux", ["-L", "openrig"], "dev.build@demo", true, 30, 30, "intended-node"));
      // Shapes this code can't read give nothing to build from.
      for (const odd of [["tmux", "attach", "-t", "=dev.build@demo"], composedTile.slice(0, 5), [...composedTile.slice(0, 3), "other-tag", ...composedTile.slice(4)]]) {
        expect(readOnlyTile(odd)).toBeNull();
        const argv = viewerArgv({ attachArgv: odd, paneCommand: "", readOnly: false }, "n9", { path: "/x/n9.shown", until: 9_999_999_999, expired: "x" });
        expect(argv.join(" ")).toContain("could not build a read-only view of this seat");
        expect(argv).not.toContain(odd[2]); // nothing of the composed command runs
      }
      // The right tag and length, but not what tile-attach.ts would compose from those parts (another tile script): not
      // read, so it fails closed.
      const otherScript = [...composedTile];
      otherScript[2] = `${composedTile[2]} ;`;
      expect(readOnlyTile(otherScript)).toBeNull();
      expect(viewerArgv({ attachArgv: otherScript, paneCommand: "", readOnly: false }, "n9", { path: "/x/n9.shown", until: 9_999_999_999, expired: "x" }).join(" "))
        .toContain("could not build a read-only view of this seat");
      // An extra argument after tmux is, by the tile's own positional contract, one more server argument: both tiles get it.
      const extra = tileAttachArgv("/usr/bin/tmux", ["-L", "openrig", "-f", "/dev/null"], "dev.build@demo", false);
      expect(readOnlyTile(extra)).toEqual(tileAttachArgv("/usr/bin/tmux", ["-L", "openrig", "-f", "/dev/null"], "dev.build@demo", true));
      // Another server argument is just another seat server: the read-only tile follows it.
      const otherServer = tileAttachArgv("/usr/bin/tmux", ["-S", "/run/other.sock"], "dev.build@demo", false);
      expect(readOnlyTile(otherServer)).toEqual(tileAttachArgv("/usr/bin/tmux", ["-S", "/run/other.sock"], "dev.build@demo", true));
      const noGate = viewerArgv({ attachArgv: composedTile, paneCommand: "", readOnly: false }, "n9");
      expect(noGate.join(" ")).toContain("could not build a read-only view of this seat");
      expect(noGate).not.toContain(composedTile[2]);
    });

    it("an open whose tile shape is unknown journals no gate for that cell, which takes no input, and says why", async () => {
      const odd: ComposedPane = { ...pane("dev.build@demo"), attachArgv: ["tmux", "attach", "-t", "=dev.build@demo"] };
      const result = await provider.openView(composed([odd, pane("dev.ops@demo")]));
      expect(result.notes?.join(" ")).toContain("dev.build · S1: OpenRig could not build a read-only view of this seat");
      expect((await viewers()).map((v) => [v.seat, v.gate])).toEqual([["dev.build@demo", undefined], ["dev.ops@demo", "open"]]);
      expect(programOf(world.terminals.get("t10")!).join(" ")).toContain("could not build a read-only view of this seat");
      expect(existsSync(gateOf("n2"))).toBe(false);
    });

    it("stop() ends the followers", async () => {
      world.applies = false;
      await provider.openView(composed([pane("dev.build@demo")]));
      provider.stop();
      world.applies = true;
      world.render(files);
      await new Promise((r) => setTimeout(r, 150));
      expect(existsSync(gateOf("n2"))).toBe(false);
    });
  });

  it("runs remote ssh viewers (interactive or read-only) as composed, with no read-only note, and migrates journals without attach", async () => {
    const remoteRw: ComposedPane = {
      seat: "dev.remote@demo", label: "dev.remote · S1", runtime: "claude-code", readOnly: false,
      paneCommand: "ssh -t box2 'tmux attach -t =dev.remote@demo'",
    };
    const remoteRo: ComposedPane = {
      seat: "dev.remote-ro@demo", label: "dev.remote-ro · S1", runtime: "claude-code", readOnly: true,
      paneCommand: "ssh -t box2 'tmux attach -r -t =dev.remote-ro@demo'",
    };
    const result = await provider.openView(composed([remoteRw, remoteRo]));
    expect(result.ok).toBe(true);
    expect((result.notes ?? []).join(" ")).not.toContain("read-only");
    const saved = await files.load();
    expect(saved.views[0]!.viewers.map((v) => v.attach)).toEqual(["remote", "remote"]);
    expect(programOf(saved.views[0]!.viewers[0]!).slice(4)).toEqual(["n2", "/bin/sh", "-c", remoteRw.paneCommand]);

    // Old journal without `attach` migrates by checking whether argv contains "openrig-tile"
    const raw = JSON.parse(readFileSync(files.journalPath, "utf8")) as { views: Array<{ viewers: Array<Record<string, unknown>> }> };
    delete raw.views[0]!.viewers[0]!.attach;
    raw.views[0]!.viewers.push({
      cellId: "cell-local", seat: "dev.local@demo", label: "dev.local · S1", nonce: "n99",
      argv: ["/bin/sh", "-c", "wrapper", "openrig-viewer", "n99", "/bin/sh", "-c", "script", "openrig-tile", "dev.local@demo", "/usr/bin/tmux"],
      readOnly: false, terminal: "t99", state: "live",
    });
    writeFileSync(files.journalPath, JSON.stringify(raw));
    const migrated = await files.load();
    expect(migrated.views[0]!.viewers.map((v) => [v.seat, v.attach])).toEqual([
      ["dev.remote@demo", "remote"],
      ["dev.remote-ro@demo", "remote"],
      ["dev.local@demo", "local"],
    ]);
  });

  it("when the app never confirms the write, the open says so: nothing opened, every seat unconfirmed, viewers and journal kept", async () => {
    world.applies = false;
    const result = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")]));
    expect(result).toMatchObject({ ok: false, opened: [], pages: 1 });
    expect(result.degraded).toEqual([
      { seat: "dev.build@demo", host: "herdr-app", code: "pane_unconfirmed", reason: expect.stringContaining("has not confirmed showing this view") },
      { seat: "dev.qa@demo", host: "herdr-app", code: "pane_unconfirmed", reason: expect.stringContaining("has not confirmed showing this view") },
    ]);
    expect(result.notes?.join(" ")).toContain("the window may not be showing it");
    expect(result.notes?.join(" ")).toContain("its interactive cells take no input until it does");
    expect(result.notes?.join(" ")).not.toContain("appears there");
    // No retry and no rollback: the viewers run and the journal keeps them.
    expect(world.log.some((e) => e.startsWith("kill:"))).toBe(false);
    expect(world.runs).toBe(2);
    expect((await files.load()).views.flatMap((v) => v.viewers).map((v) => [v.seat, v.state])).toEqual([["dev.build@demo", "live"], ["dev.qa@demo", "live"]]);
    expect(world.log.some((e) => e.startsWith("do:layout.select"))).toBe(false);
  });

  it("a confirmed open lists every seat as opened and none as unconfirmed", async () => {
    const result = await provider.openView(composed([pane("dev.build@demo")]));
    expect(result).toMatchObject({ ok: true, opened: ["dev.build@demo"], degraded: [] });
  });

  it("opens nothing when neither herdr-app nor this machine's herdr-core answers, and gives no attach-by-hand recipe", async () => {
    world.statusKind = "unavailable";
    world.coreDown = true;
    const result = await provider.openView(composed([pane("dev.build@demo")]));
    expect(result).toMatchObject({ ok: false, code: "herdr_app_unavailable" });
    expect(world.runs).toBe(0);
    // The message names the test's temp folder, and its random name can contain "ssh"; look for a recipe outside it.
    expect(JSON.stringify(result).split(home).join("<home>")).not.toMatch(/ssh|tmux attach/);
  });

  it("with no window at the app home and no core answering, says it looked on the daemon's own machine; a window that is there but doesn't answer isn't told that", async () => {
    makeProvider({ hostname: "daemon-host" });
    world.statusKind = "unavailable";
    world.coreDown = true;
    const missing = await provider.openView(composed([pane("dev.build@demo")]));
    expect(missing.error).toContain("This daemon looked on its own machine (daemon-host), and the daemon's herdr-core didn't answer either (timed out), so the view couldn't be placed there for a herdr-app on another machine. Nothing was started.");
    world.coreDown = false;
    world.statusKind = "unknown";
    const silent = await provider.openView(composed([pane("dev.build@demo")]));
    expect(silent).toMatchObject({ ok: false, code: "herdr_app_unavailable" });
    expect(silent.error).not.toContain("own machine");
    expect(world.runs).toBe(0);
  });

  it("refuses to overwrite a rig.json someone else wrote, before starting anything", async () => {
    writeFileSync(files.rigPath, "{\"id\":\"mine\"}\n");
    const result = await provider.openView(composed([pane("dev.build@demo")]));
    expect(result).toMatchObject({ ok: false, code: "rig_layout_not_owned" });
    expect(world.runs).toBe(0);
    expect(readFileSync(files.rigPath, "utf8")).toBe("{\"id\":\"mine\"}\n");
  });

  it("a mod folder the person changed doesn't block the open: it stays as it is, the other mods install, and the open's notes say why", async () => {
    const appHome = join(home, "app");
    mkdirSync(join(appHome, "mods", "rig-pad"), { recursive: true });
    writeFileSync(join(appHome, "mods", "rig-pad", "main.js"), "// the person's own rig-pad");
    // Wired as startup wires it: the real installer.
    makeProvider({
      ensureMods: async () => {
        const installed = await installRigMods(appHome);
        if (!installed.ok) return { ok: false, error: describeModInstall(installed) };
        return { ok: true, ...(installed.refused.length || installed.error ? { notes: [describeModInstall(installed)] } : {}) };
      },
    });
    const result = await provider.openView(composed([pane("dev.build@demo")]));
    expect(result).toMatchObject({ ok: true, opened: ["dev.build@demo"] });
    expect(result.notes?.[0]).toMatch(/kept rig-pad unchanged\. .*rig-pad isn't the copy OpenRig installed/);
    expect(readFileSync(join(appHome, "mods", "rig-pad", "main.js"), "utf8")).toBe("// the person's own rig-pad");
    expect(existsSync(join(appHome, "mods", "rig-strip", "main.js"))).toBe(true);
  });

  it("only a needed mod that is missing stops an open, before any hc run or layout write; closeView and reconcile on an earlier view still work", async () => {
    const opened = await provider.openView(composed([pane("dev.build@demo")]));
    expect(opened.ok).toBe(true);
    const viewId = opened.space!.id;
    const runsBefore = world.runs;
    const writesBefore = world.log.filter((e) => e.startsWith("write:")).length;

    makeProvider({
      ensureMods: async () => ({ ok: false, error: "OpenRig's herdr-app mods rig-pad are missing and could not be installed. OpenRig's rig-pad mod is missing from /shipped; reinstall OpenRig." }),
    });
    const refused = await provider.openView(composed([pane("dev.qa@demo")]));
    expect(refused).toMatchObject({ ok: false, code: "herdr_app_mods" });
    expect(refused.error).toBe("OpenRig's herdr-app mods rig-pad are missing and could not be installed. OpenRig's rig-pad mod is missing from /shipped; reinstall OpenRig. Nothing was started.");
    expect(world.runs).toBe(runsBefore);
    expect(world.log.filter((e) => e.startsWith("write:")).length).toBe(writesBefore);

    expect(await provider.reconcile()).toEqual([]);
    const closed = await provider.closeView(viewId);
    expect(closed.ok).toBe(true);
    expect(world.terminals.get("t10")!.state).toBe("finished");
  });

  it("rolls back a failed open: the started viewer leaves the file first, then only it is ended", async () => {
    world.failRun.add(2);
    const result = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")]));
    expect(result).toMatchObject({ ok: false, code: "viewer_start_failed" });
    expect(world.terminals.get("t10")!.state).toBe("finished");
    // Not shown (main), so the app reads the rewritten file when it shows Rig: the end follows the write.
    expect(world.log.indexOf("kill:t10")).toBeGreaterThan(world.log.lastIndexOf("write:"));
    expect(world.log.filter((e) => e.startsWith("write:"))).toEqual(["write:"]);
  });
});

describe("HerdrAppProvider removal: rewrite first, end only after the app applied it", () => {
  async function opened() {
    const r = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")]));
    world.log = [];
    return r.space!.id;
  }

  it("with the Rig layout shown: writes without the cells, waits for the exact acknowledgement, then ends only those viewers", async () => {
    const id = await opened();
    const result = await provider.closeView(id);
    expect(result.ok).toBe(true);
    const write = world.log.indexOf("write:");
    expect(world.log.indexOf("kill:t10")).toBeGreaterThan(write);
    expect(world.log.indexOf("kill:t11")).toBeGreaterThan(write);
    expect(await provider.listViews()).toEqual([]);
  });

  it("keeps the viewers running while the app hasn't applied the removal (stale acknowledgement), and ends them once it has", async () => {
    const id = await opened();
    world.applies = false; // the ack still names the revision that shows t10 and t11
    const result = await provider.closeView(id);
    expect(result.notes?.join(" ")).toContain("left running");
    expect(world.terminals.get("t10")!.state).toBe("live");
    world.applies = true;
    world.render(files);
    await provider.reconcile();
    expect(world.terminals.get("t10")!.state).toBe("finished");
    expect(world.terminals.get("t11")!.state).toBe("finished");
  });

  it("rejects an acknowledgement of the right revision that still lists a removed terminal", async () => {
    const id = await opened();
    // The record names the new revision, but the removed viewer is still listed as shown.
    world.stillShown = ["t10"];
    await provider.closeView(id);
    const state = JSON.parse(readFileSync(files.journalPath, "utf8")) as { revision: string };
    expect(world.ack).toEqual({ revision: state.revision, terminals: ["t10"] });
    expect(world.terminals.get("t10")!.state).toBe("live");
    expect(world.terminals.get("t11")!.state).toBe("live"); // the whole removal waits
  });

  it("keeps the viewers running when herdr-app's state is uncertain", async () => {
    const id = await opened();
    world.statusKind = "unknown";
    const result = await provider.closeView(id);
    expect(world.terminals.get("t10")!.state).toBe("live");
    expect(result.notes?.join(" ")).toContain("uncertain");
  });

  it("with another layout shown: ends them right after the rewrite (the app reads the new file when Rig shows)", async () => {
    const id = await opened();
    world.layout = "main";
    world.applies = false;
    await provider.closeView(id);
    expect(world.log.indexOf("kill:t10")).toBeGreaterThan(world.log.indexOf("write:"));
  });

  it("leaves a viewer in place when it can't be verified as this OpenRig's", async () => {
    const id = await opened();
    world.terminals.get("t11")!.labels["openrig.op"] = "someone-else";
    const result = await provider.closeView(id);
    expect(world.terminals.get("t11")!.state).toBe("live");
    expect(result.notes?.join(" ")).toContain("can't be verified");
  });

  it("writes a viewer that ended outside OpenRig as an ended cell, so the layout never references it", async () => {
    await opened();
    world.terminals.get("t10")!.state = "finished";
    const notes = await provider.reconcile();
    expect(notes.join(" ")).toContain("ended outside OpenRig");
    const tree = JSON.parse(readFileSync(files.rigPath, "utf8")) as LayoutNode;
    expect(referencedTerminals(tree)).toEqual(["t11"]);
    expect(JSON.stringify(tree)).toContain("rig-ended");
  });
});

describe("HerdrAppProvider.status and core diagnostics", () => {
  it("names the runner's herdr-core (not a mutated process.env) and the shared-core assumption in status and open diagnostics", async () => {
    makeProvider({ core: { session: "herdr-app-sb", socket: "/srv/core.sock" } });
    const saved = { session: process.env.HC_SESSION, socket: process.env.HC_SOCKET };
    try {
      process.env.HC_SESSION = "wrong-env-session";
      process.env.HC_SOCKET = "/wrong/env.sock";
      const st = await provider.status();
      expect(st.core).toEqual({ session: "herdr-app-sb", socket: "/srv/core.sock" });
      expect(st.assumption).toBe("viewers are started with hc in this core; herdr-app must be a client of it");
    } finally {
      for (const [key, value] of [["HC_SESSION", saved.session], ["HC_SOCKET", saved.socket]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }

    // 1. herdr_app_unavailable names the runner's core
    world.statusKind = "unavailable";
    world.coreDown = true;
    const unavail = await provider.openView(composed([pane("dev.build@demo")]));
    expect(unavail.error).toContain('herdr-core session "herdr-app-sb" (socket /srv/core.sock)');

    // 2. viewer_start_failed names the runner's core and hc's error
    world.coreDown = false;
    world.statusKind = "ok";
    world.failRun.add(1);
    const startFailed = await provider.openView(composed([pane("dev.build@demo")]));
    expect(startFailed.code).toBe("viewer_start_failed");
    expect(startFailed.error).toContain('herdr-core session "herdr-app-sb" (socket /srv/core.sock)');
    expect(startFailed.error).toContain("spawn failed");
    expect(startFailed.error).toContain("herdr-app has to be one of its clients");

    // 3. reveal() no-ack note names the runner's core
    world.failRun.clear();
    world.applies = false;
    const noAck = await provider.openView(composed([pane("dev.build@demo")]));
    expect(noAck).toMatchObject({ ok: false, opened: [] });
    expect(noAck.notes?.join(" ")).toContain('herdr-core session "herdr-app-sb" (socket /srv/core.sock)');

    // 4. status() survives a corrupt journal and reports pendingStarts: "unknown"
    writeFileSync(files.journalPath, "{corrupt json");
    const corruptStatus = await provider.status();
    expect(corruptStatus.available).toBe(true);
    expect(corruptStatus.pendingStarts).toBe("unknown");
  });
});

describe("HerdrAppProvider core placement: no window on this machine, a herdr-core that answers", () => {
  const coreOpen = async (panes: ComposedPane[]) => {
    world.statusKind = "unavailable";
    return provider.openView(composed(panes));
  };

  it("places the view in herdr-core: one space, one tab per seat, the writable tile at once beside the size watch, and no layout file, mods or window", async () => {
    makeProvider({ hostname: "box", ensureMods: async () => ({ ok: false, error: "mods are a local window's" }) });
    const build = pane("dev.build@demo");
    const qa = pane("dev.qa@demo", true);
    const result = await coreOpen([build, qa]);
    const viewId = result.space!.id;
    expect(result).toMatchObject({ ok: true, provider: "herdr-app", opened: ["dev.build@demo", "dev.qa@demo"], degraded: [], pages: 1,
      space: { label: "demo" }, placement: { mode: "core", visibility: "unconfirmed", viewId, host: "box" } });
    // Nothing local is asked to show it: no app command, no layout file.
    expect(world.log.some((e) => e.startsWith("do:") || e.startsWith("write:"))).toBe(false);
    expect(existsSync(files.rigPath)).toBe(false);

    const [buildT, qaT] = [world.terminals.get("t10")!, world.terminals.get("t11")!];
    const journal = (await files.load()).views[0]!;
    expect(journal).toMatchObject({ id: viewId, placement: "core" });
    expect(buildT.labels).toMatchObject({ "openrig.daemon": "inst1", "openrig.role": "viewer", "herdr.space": `openrig-${viewId}`, "herdr.tab": `openrig-${journal.viewers[0]!.cellId}` });
    expect(qaT.labels).toMatchObject({ "herdr.space": `openrig-${viewId}`, "herdr.tab": `openrig-${journal.viewers[1]!.cellId}` });
    expect(buildT.labels["herdr.tab"]).not.toBe(qaT.labels["herdr.tab"]);
    // Both start in the view's own folder, which herdr names the space after.
    const folder = join(home, "spaces", `demo-${viewId}`);
    expect(world.cwds).toEqual([folder, folder]);
    expect(existsSync(folder)).toBe(true);
    // The interactive tile runs at once (no gate file, no read-only stand-in) beside the headless-size watch.
    expect(programOf(buildT).slice(6)).toEqual(build.attachArgv);
    expect(programOf(buildT)[2]).toContain("refresh-client");
    expect(programOf(buildT).join(" ")).not.toContain(".shown");
    expect(journal.viewers.map((v) => [v.state, v.gate])).toEqual([["live", undefined], ["live", undefined]]);
    // A read-only seat is shown as composed.
    expect(programOf(qaT).slice(6)).toEqual(qa.attachArgv);
    // herdr-app names an unnamed tab after argv[4] of a `sh -c` wrapper: the seat's label. Both the command hc runs (the
    // resume file's launcher, kept) and the viewer program it execs carry it; each script's first shift drops it, and the
    // program then has the nonce the ownership check reads.
    for (const [t, p, v] of [[buildT, build, journal.viewers[0]!], [qaT, qa, journal.viewers[1]!]] as const) {
      expect(t.keep).toBe(true);
      expect(t.argv).toEqual(["/bin/sh", "-c", 'shift; exec /bin/sh "$1"', "openrig-viewer", p.label, join(home, "tiles", `${v.nonce}.sh`)]);
      expect(recordOf(t.argv)).toEqual(t.argv);
      expect(programOf(t).slice(2, 6)).toEqual([expect.stringMatching(/^shift; shift;/), "openrig-viewer", p.label, v.nonce]);
      expect(v.argv).toEqual(t.argv);
    }
  });

  it("a rig's view takes the rig's name for its space and result, never the rig's id", async () => {
    makeProvider({ hostname: "box" });
    world.statusKind = "unavailable";
    const panes = [pane("dev.build@jq")];
    const result = await provider.openView({ id: "rig:01M8A93ATQHXRQA5ZN3706JJHD", rigName: "jq", opened: panes, absent: [], degraded: [],
      pages: [panes], viewDescriptor: { kind: "following", name: "rig:01M8A93ATQHXRQA5ZN3706JJHD" } });
    const viewId = result.space!.id;
    expect(result.space).toEqual({ id: viewId, label: "jq" });
    expect(world.cwds).toEqual([join(home, "spaces", `jq-${viewId}`)]);
  });

  it("status says a view can be placed in core (not that a window is here) only while the core answers and no window is there", async () => {
    makeProvider({ hostname: "box" });
    world.statusKind = "unavailable";
    const placed = await provider.status();
    expect(placed).toMatchObject({ available: true, placement: "core", host: "box", capabilities: { rigLayout: false } });
    expect(placed.assumption).toContain("views are placed in this core");
    world.coreDown = true;
    const nowhere = await provider.status();
    expect(nowhere.available).toBe(false);
    expect(nowhere.placement).toBeUndefined();
    world.coreDown = false;
    world.statusKind = "unknown"; // a window that's there but silent: never placed past it
    const silent = await provider.status();
    expect(silent.available).toBe(false);
    expect(silent.placement).toBeUndefined();
    expect((await provider.openView(composed([pane("dev.build@demo")]))).code).toBe("herdr_app_unavailable");
    expect(world.runs).toBe(0);
  });

  it("closing a core view ends its verified viewers directly, with no window and no layout write, and says the removal isn't seen", async () => {
    makeProvider({ hostname: "box" });
    const opened = await coreOpen([pane("dev.build@demo"), pane("dev.qa@demo")]);
    world.log = [];
    const closed = await provider.closeView(opened.space!.id);
    expect(closed.ok).toBe(true);
    expect([world.terminals.get("t10")!.state, world.terminals.get("t11")!.state]).toEqual(["finished", "finished"]);
    expect(world.log.some((e) => e.startsWith("write:"))).toBe(false);
    expect(closed.notes?.join(" ")).toContain("A herdr-app connected to box removes its tabs when it next refreshes; OpenRig can't see that window.");
    expect((await files.load()).views).toEqual([]);
    expect(existsSync(join(home, "spaces", `demo-${opened.space!.id}`))).toBe(false);
  });

  it("a core viewer that ended is recorded without a layout write; one brought back as a shell is reported once, never ended, and named on close", async () => {
    const opened = await coreOpen([pane("dev.build@demo"), pane("dev.qa@demo")]);
    world.log = [];
    world.terminals.get("t10")!.state = "finished"; // its tab was closed
    // core kept it and lost its program, and its resume file is gone, so herdr-core brought back a shell, a new process.
    rmSync(resumeFileOf(world.terminals.get("t11")!.resumeArgv!));
    Object.assign(world.terminals.get("t11")!, { argv: ["/bin/bash"], pid: 99_999 });
    world.processes.set(99_999, "/bin/bash");
    expect(await provider.reconcile()).toEqual([
      "dev.build · S1: its viewer ended outside OpenRig (its tab was closed, or herdr-core ended it).",
      "dev.qa · S1: viewer t11 came back as a plain shell after herdr-core lost its program; OpenRig left it running, close its tab.",
    ]);
    expect(await provider.reconcile()).toEqual([]);
    expect(world.log.some((e) => e.startsWith("write:"))).toBe(false);
    expect((await files.load()).views[0]!.viewers.map((v) => [v.state, v.terminal])).toEqual([["ended", null], ["replaced", "t11"]]);

    const closed = await provider.closeView(opened.space!.id);
    expect(closed.notes?.join(" ")).toContain("dev.qa · S1: its viewer t11 is a plain shell now; OpenRig left it running, close its tab.");
    // A shell's tab stays: the note doesn't say the app removes it.
    expect(closed.notes?.join(" ")).toContain("removes the tabs of the viewers OpenRig ended, not those left running, when it next refreshes");
    expect(closed.notes?.join(" ")).not.toContain("removes its tabs");
    expect(world.terminals.get("t11")!.state).toBe("live");
    expect(world.log.some((e) => e.startsWith("kill:"))).toBe(false);
  });

  it("a core viewer that became a shell since the last check is left running on close: its tab isn't said to go, and the view's folder stays", async () => {
    makeProvider({ hostname: "box" });
    const opened = await coreOpen([pane("dev.build@demo"), pane("dev.qa@demo")]);
    const folder = join(home, "spaces", `demo-${opened.space!.id}`);
    // core lost its program after the last reconcile: a shell, a new process, which is never this viewer's.
    Object.assign(world.terminals.get("t11")!, { argv: ["/bin/bash"], pid: 99_999 });
    world.processes.set(99_999, "/bin/bash");
    world.log = [];
    const closed = await provider.closeView(opened.space!.id);
    const said = closed.notes?.join(" ") ?? "";
    // Its resume file is still there, so it can't be told apart yet: its end stays pending, and it's never killed.
    expect(said).toContain("Viewer t11 was left running for now: herdr-core restarted it, and OpenRig can't tell yet whether it runs the viewer again");
    expect((await files.load()).pendingEnds.map((p) => p.terminal)).toEqual(["t11"]);
    expect(said).toContain("removes the tabs of the viewers OpenRig ended, not those left running, when it next refreshes");
    expect(said).not.toContain("removes its tabs");
    expect([world.terminals.get("t10")!.state, world.terminals.get("t11")!.state]).toEqual(["finished", "live"]);
    expect(world.log).not.toContain("kill:t11");
    // The shell's working directory is the view's folder: it isn't removed under it.
    expect(existsSync(folder)).toBe(true);
  });

  it("a core view's folder stays while a viewer the close couldn't end yet still runs in it", async () => {
    makeProvider({ hostname: "box" });
    const opened = await coreOpen([pane("dev.build@demo")]);
    const folder = join(home, "spaces", `demo-${opened.space!.id}`);
    world.coreDown = true;
    const closed = await provider.closeView(opened.space!.id);
    expect(closed.notes?.join(" ")).toContain("core could not be asked");
    expect(closed.notes?.join(" ")).not.toContain("removes its tabs");
    expect(world.terminals.get("t10")!.state).toBe("live");
    expect(existsSync(folder)).toBe(true);
  });

  it("a failed core start is rolled back by ending what started, with no layout write", async () => {
    world.failRun.add(2);
    const result = await coreOpen([pane("dev.build@demo"), pane("dev.qa@demo")]);
    expect(result).toMatchObject({ ok: false, code: "viewer_start_failed" });
    expect(result.error).toContain("this open was rolled back");
    expect(world.terminals.get("t10")!.state).toBe("finished");
    expect(world.log.some((e) => e.startsWith("write:"))).toBe(false);
    expect((await files.load()).views).toEqual([]);
  });

  it("layout and core views side by side: the Rig layout lists layout viewers only, across a restart, and each closes its own way", async () => {
    world.statusKind = "ok";
    await provider.openView(composed([pane("dev.build@demo")])); // t10, in the Rig layout
    const core = await coreOpen([pane("dev.qa@demo")]); // t11, in core
    expect(world.log.filter((e) => e.startsWith("write:"))).toEqual(["write:t10"]);
    // A layout viewer ends while the daemon is down; the restarted provider rewrites the layout from layout views only.
    world.statusKind = "ok";
    world.terminals.get("t10")!.state = "finished";
    makeProvider();
    world.log = [];
    await provider.reconcile();
    expect(world.log.filter((e) => e.startsWith("write:"))).toEqual(["write:"]);
    expect(referencedTerminals(JSON.parse(readFileSync(files.rigPath, "utf8")) as LayoutNode)).not.toContain("t11");
    world.statusKind = "unavailable";
    world.log = [];
    await provider.closeView(core.space!.id);
    expect(world.terminals.get("t11")!.state).toBe("finished");
    expect(world.log.some((e) => e.startsWith("write:"))).toBe(false);
  });
});

describe("HerdrAppProvider across a herdr-core restart, and opening a view again", () => {
  const coreOpen = async (panes: ComposedPane[]) => {
    world.statusKind = "unavailable";
    return provider.openView(composed(panes));
  };
  const shownTerminals = () => referencedTerminals(JSON.parse(readFileSync(files.rigPath, "utf8")) as LayoutNode);

  it("each resume file reports the command hc runs as the viewer's resume record, from the viewer's own process, keeping the token from the viewer", async () => {
    await provider.openView(composed([pane("dev.build@demo")])); // t10, in the Rig layout
    await coreOpen([pane("dev.qa@demo")]); // t11, in core, its tab named
    for (const address of ["t10", "t11"]) {
      const t = world.terminals.get(address)!;
      const file = resumeFileOf(t.argv);
      const out = join(home, `${address}.record`);
      // A test has no terminal, so the record goes to a file instead of /dev/tty, and the viewer program (which waits on
      // its seat) is a stand-in that prints what it sees. The command hc runs, and the record, are unchanged.
      writeFileSync(file, readFileSync(file, "utf8").replace("> /dev/tty", `> '${out}'`)
        .replace(/^exec .*$/m, () => `exec /bin/sh -c 'printf "%s|%s" "\${OSC7577_TOKEN-unset}" "$$"'`));
      const [token, pid] = execFileSync(t.argv[0]!, t.argv.slice(1), { env: { PATH: process.env["PATH"], OSC7577_TOKEN: "t0ken" }, encoding: "utf8" }).split("|");
      expect(token).toBe("unset");
      const record = readFileSync(out, "utf8");
      expect(record.startsWith("\u001b]7577;") && record.endsWith("\u001b\\")).toBe(true);
      const [body, mac] = record.slice(7, -2).split(":mac=");
      expect(body).toMatch(new RegExp(`^pid=${pid}:time=[1-9][0-9]*:argv=`));
      expect(body!.split(":argv=")[1]!.split(",").map((b) => Buffer.from(b, "base64").toString())).toEqual(t.argv);
      expect(mac).toBe(createHash("sha256").update(`${body}:t0ken`).digest("hex"));
    }
  });

  it("after a herdr-core restart each kept viewer is the same viewer again: same address, live, its cell and gate kept, nothing started, ended or rewritten", async () => {
    await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo", true)]));
    world.log = [];
    world.restart();
    expect(await provider.reconcile()).toEqual([]);
    expect((await files.load()).views[0]!.viewers.map((v) => [v.terminal, v.state])).toEqual([["t10", "live"], ["t11", "live"]]);
    expect(shownTerminals()).toEqual(["t10", "t11"]);
    // The resumed gated viewer finds its gate open, so it runs the writable tile again.
    expect(existsSync(join(home, "viewers", "n2.shown"))).toBe(true);
    expect(world.log.filter((e) => /^(run|kill|write):/.test(e))).toEqual([]);
    // A core-placed view's viewers come back the same way: no shell to report.
    await coreOpen([pane("dev.ops@demo")]);
    world.restart();
    expect(await provider.reconcile()).toEqual([]);
    expect((await files.load()).views.flatMap((v) => v.viewers).map((v) => v.state)).toEqual(["live", "live", "live"]);
    // herdr-core reports a resumed terminal's argv as its shell; it's still OpenRig's viewer, so closing the view ends it.
    expect(world.terminals.get("t10")!.argv).toEqual(CORE_SHELL);
    world.statusKind = "ok";
    const rigView = (await files.load()).views.find((v) => v.placement !== "core")!;
    await provider.closeView(rigView.id);
    expect([world.terminals.get("t10")!.state, world.terminals.get("t11")!.state]).toEqual(["finished", "finished"]);
  });

  it("a kept viewer herdr-core restarted whose process the OS table can't show is left as it is and said once, never removed", async () => {
    await provider.openView(composed([pane("dev.build@demo")]));
    world.restart();
    world.processTable = "unknown";
    const notes = await provider.reconcile();
    expect(notes).toEqual([expect.stringContaining("dev.build · S1: viewer t10 came back after herdr-core lost its program, and OpenRig can't tell whether it runs the viewer again; it's left as it is.")]);
    expect(await provider.reconcile()).toEqual([]);
    expect((await files.load()).views[0]!.viewers.map((v) => [v.terminal, v.state, v.resumeUnknown])).toEqual([["t10", "live", true]]);
    expect(shownTerminals()).toEqual(["t10"]);
    // Once the table can be read, the viewer is known again, with nothing more to say.
    world.processTable = "ok";
    expect(await provider.reconcile()).toEqual([]);
    expect((await files.load()).views[0]!.viewers.map((v) => [v.state, v.resumeUnknown])).toEqual([["live", undefined]]);
  });

  it("a slow resume, whose new pid herdr-core publishes before the viewer runs again, keeps its cell and is the viewer once it runs, in both placements", async () => {
    const rig = await provider.openView(composed([pane("dev.build@demo")]));
    await coreOpen([pane("dev.ops@demo")]);
    // Each viewer's last start left its pid number beside its resume file. It's the old process's, and decides nothing.
    for (const viewer of (await files.load()).views.flatMap((v) => v.viewers)) {
      writeFileSync(join(home, "tiles", `${viewer.nonce}.pid`), String(world.terminals.get(viewer.terminal!)!.pid));
    }
    world.restart({ slow: true });
    const said = await provider.reconcile();
    expect(said).toEqual([
      expect.stringContaining("dev.build · S1: viewer t10 came back after herdr-core lost its program, and OpenRig can't tell whether it runs the viewer again; it's left as it is."),
      expect.stringContaining("dev.ops · S1: viewer t11 came back after herdr-core lost its program, and OpenRig can't tell whether it runs the viewer again; it's left as it is."),
    ]);
    expect((await files.load()).views.flatMap((v) => v.viewers).map((v) => [v.terminal, v.state])).toEqual([["t10", "live"], ["t11", "live"]]);
    expect(shownTerminals()).toEqual(["t10"]);
    // The resumes reach their viewers.
    world.finishResumes();
    expect(await provider.reconcile()).toEqual([]);
    expect((await files.load()).views.flatMap((v) => v.viewers).map((v) => [v.state, v.resumeUnknown])).toEqual([["live", undefined], ["live", undefined]]);
    world.statusKind = "ok";
    await provider.closeView(rig.space!.id);
    expect(world.terminals.get("t10")!.state).toBe("finished");
  });

  it("a shell that got a lost viewer's old pid number is never ended on close; a viewer that did resume still is", async () => {
    const opened = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")]));
    const before = world.terminals.get("t10")!.pid!;
    writeFileSync(join(home, "tiles", "n2.pid"), String(before));
    world.restart();
    // t10's resume failed and herdr-core fell back to a shell, which the OS gave the viewer's old number.
    const t10 = world.terminals.get("t10")!;
    world.processes.delete(t10.pid!);
    t10.pid = before;
    world.processes.set(before, CORE_SHELL.join(" "));
    world.log = [];
    world.statusKind = "ok";
    const closed = await provider.closeView(opened.space!.id);
    // Its resume file is still there, so it can't be told apart from a resume on its way: its end stays pending, unkilled.
    expect(closed.notes?.join(" ")).toContain("Viewer t10 was left running for now: herdr-core restarted it, and OpenRig can't tell yet whether it runs the viewer again");
    expect([world.terminals.get("t10")!.state, world.terminals.get("t11")!.state]).toEqual(["live", "finished"]);
    expect((await files.load()).pendingEnds.map((p) => p.terminal)).toEqual(["t10"]);
    await provider.reconcile();
    expect(world.terminals.get("t10")!.state).toBe("live");
    expect(world.log).not.toContain("kill:t10");
  });

  // A viewer's wrapper waits once its tile ends, or once its gate's window does. Each wrapper runs here in a real shell, as its
  // terminal runs it, with stand-ins for its tiles, and the provider reads the OS process table's command at its pid.
  it("a resumed viewer is still the viewer once its tile ends or its gate's window does, and closing ends it, in both placements", async () => {
    const rig = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")])); // t10, t11 in the Rig layout
    await coreOpen([pane("dev.ops@demo")]); // t12 in core
    world.restart();
    const viewers = (await files.load()).views.flatMap((v) => v.viewers);
    const started: number[] = [];
    const waitAt = async (terminal: string, gateExpired: boolean) => {
      const nonce = viewers.find((v) => v.terminal === terminal)!.nonce;
      const program = programOf({ argv: [join(home, "tiles", `${nonce}.sh`)] });
      program[program.lastIndexOf("openrig-tile") - 1] = "exit 3"; // the writable tile's attach returns at once
      if (program[2]!.includes("g=$1")) {
        program[8] = "exec sleep 30"; // the read-only tile runs until the wrapper stops it
        if (gateExpired) { program[5] = join(home, "never-opened.shown"); program[6] = "1"; } // the window ended, gate closed
        else writeFileSync(program[5]!, ""); // the gate is open
      }
      const child = spawn(program[0]!, program.slice(1), { detached: true, stdio: "ignore", env: { PATH: process.env["PATH"] } });
      started.push(child.pid!);
      // It waits once a `tail -f /dev/null` runs at its pid or as its child.
      for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
        const rows = await readProcessTable();
        if (rows.some((r) => (r.pid === child.pid || r.ppid === child.pid) && /(?:^|\/)tail -f \/dev\/null$/.test(r.command))) {
          const command = rows.find((r) => r.pid === child.pid)?.command;
          expect(command).toContain(`openrig-viewer `);
          // herdr-core reports the terminal at its pid: the provider reads this command there.
          world.processes.set(world.terminals.get(terminal)!.pid!, command!);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`${terminal}'s wrapper never reached its wait`);
    };
    try {
      await waitAt("t10", false);
      await waitAt("t11", true);
      await waitAt("t12", false);
      expect(await provider.reconcile()).toEqual([]);
      world.log = [];
      world.statusKind = "ok";
      await provider.closeView(rig.space!.id);
      await provider.closeView((await files.load()).views.find((v) => v.placement === "core")!.id);
      expect(["t10", "t11", "t12"].map((t) => world.terminals.get(t)!.state)).toEqual(["finished", "finished", "finished"]);
      expect(world.log).toEqual(expect.arrayContaining(["kill:t10", "kill:t11", "kill:t12"]));
    } finally {
      for (const pid of started) try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("a bare wait at a resumed viewer's pid, with no viewer id on its command line, is never ended on close", async () => {
    const opened = await provider.openView(composed([pane("dev.build@demo")]));
    world.restart();
    world.processes.set(world.terminals.get("t10")!.pid!, "tail -f /dev/null");
    world.log = [];
    world.statusKind = "ok";
    const closed = await provider.closeView(opened.space!.id);
    expect(closed.notes?.join(" ")).toContain("Viewer t10 was left running for now: herdr-core restarted it, and OpenRig can't tell yet whether it runs the viewer again");
    expect(world.terminals.get("t10")!.state).toBe("live");
    await provider.reconcile();
    expect(world.terminals.get("t10")!.state).toBe("live");
    expect(world.log).not.toContain("kill:t10");
  });

  it("a reopen whose new view herdr-app hasn't shown keeps the earlier open, and closes it once the app shows the new one", async () => {
    const first = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")]));
    world.terminals.get("t10")!.state = "finished"; // a viewer ended, so the earlier open is stale
    world.applies = false;
    const again = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")]));
    expect(again).toMatchObject({ ok: false, opened: [] });
    expect(again.notes?.join(" ")).toContain("The earlier open of this view stays until herdr-app shows this one");
    expect((await files.load()).views.map((v) => [v.id, v.supersededBy])).toEqual([[first.space!.id, again.space!.id], [again.space!.id, undefined]]);
    expect(world.terminals.get("t11")!.state).toBe("live");
    // The app shows the new view later: the next reconcile closes the earlier open, through the usual close.
    world.applies = true;
    world.render(files);
    await provider.reconcile();
    expect((await files.load()).views.map((v) => v.id)).toEqual([again.space!.id]);
    expect(world.terminals.get("t11")!.state).toBe("finished");
    expect(shownTerminals()).toEqual(["t12", "t13"]);
  });

  it("a tab name with control characters (C0, DEL or C1) still makes a resume record herdr-core accepts; the viewer keeps its label", async () => {
    const odd: ComposedPane = { ...pane("dev.build@demo"), label: "dev.build\t·\nS1\u0085" };
    await coreOpen([odd]);
    const t = world.terminals.get("t10")!;
    const record = recordOf(t.argv)!;
    // Rust's char::is_control, which herdr-core's protocol refuses: C0, DEL and C1.
    expect(record.some((word) => /[\u0000-\u001f\u007f-\u009f]/.test(word))).toBe(false);
    expect(record[4]).toBe("dev.build · S1 ");
    expect(programOf(t).slice(4, 5)).toEqual(["dev.build\t·\nS1\u0085"]);
  });

  it("a kept viewer herdr-core brings back as a plain shell (no resume record) is never shown as the viewer: its cell is rewritten without it, and the shell is left running", async () => {
    await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")]));
    rmSync(join(home, "tiles", "n3.sh"));
    world.log = [];
    world.restart();
    const notes = await provider.reconcile();
    expect(notes).toEqual([expect.stringContaining("dev.qa · S1: viewer t11 came back as a plain shell after herdr-core lost its program; its cell no longer shows it, and OpenRig left the shell running")]);
    expect(shownTerminals()).toEqual(["t10"]);
    expect(world.terminals.get("t11")!.state).toBe("live");
    expect(world.log.some((e) => e.startsWith("kill:"))).toBe(false);
    expect(await provider.reconcile()).toEqual([]);
  });

  it("opening a view again reuses the earlier open while every viewer runs, after a core restart too: one view, nothing started, the same view selected", async () => {
    const panes = () => [pane("dev.build@demo"), pane("dev.qa@demo", true)];
    const first = await provider.openView(composed(panes()));
    world.log = [];
    const again = await provider.openView(composed(panes()));
    expect(again).toMatchObject({ ok: true, opened: ["dev.build@demo", "dev.qa@demo"], degraded: [], space: first.space });
    expect(world.runs).toBe(2);
    expect((await files.load()).views.map((v) => v.id)).toEqual([first.space!.id]);
    expect(world.log.some((e) => e.startsWith("kill:"))).toBe(false);
    expect(world.log).toContain(`do:layout.select:{"stack":"rig-work","child":"${first.space!.id}"}`);
    world.restart();
    expect((await provider.openView(composed(panes()))).space).toEqual(first.space);
    expect(world.runs).toBe(2);
  });

  it("opening a view again replaces an earlier open whose viewer ended: the new view shows first, then the old one's viewers end and it leaves the file, journal and tiles", async () => {
    const first = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")]));
    world.terminals.get("t10")!.state = "finished"; // its viewer ended outside OpenRig
    world.log = [];
    const again = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")]));
    expect(again).toMatchObject({ ok: true, opened: ["dev.build@demo", "dev.qa@demo"] });
    expect(again.space!.id).not.toBe(first.space!.id);
    expect((await files.load()).views.map((v) => v.id)).toEqual([again.space!.id]);
    expect(world.terminals.get("t11")!.state).toBe("finished");
    // The new view is selected (it must be there at all), and only then does the old one's viewer end.
    const selected = world.log.indexOf(`do:layout.select:{"stack":"rig-work","child":"${again.space!.id}"}`);
    expect(selected).toBeGreaterThanOrEqual(0);
    expect(world.log.indexOf("kill:t11")).toBeGreaterThan(selected);
    expect(shownTerminals()).toEqual(["t12", "t13"]);
    expect([existsSync(join(home, "tiles", "n2.sh")), existsSync(join(home, "tiles", "n3.sh"))]).toEqual([false, false]);
  });

  it("a reopen replaces an earlier open whose cell gave up waiting for herdr-app (its cell says to open the view again)", async () => {
    // Long enough for the reopen's own cell to be shown inside its window, short enough for the first to end.
    makeProvider({ gateWindowMs: 400 });
    world.applies = false;
    const first = await provider.openView(composed([pane("dev.build@demo")]));
    await new Promise((r) => setTimeout(r, 500));
    world.applies = true;
    const again = await provider.openView(composed([pane("dev.build@demo")]));
    expect(again).toMatchObject({ ok: true, opened: ["dev.build@demo"] });
    expect(again.space!.id).not.toBe(first.space!.id);
    expect((await files.load()).views.map((v) => v.id)).toEqual([again.space!.id]);
    expect(world.terminals.get("t10")!.state).toBe("finished");
  });

  it("a reopen with other seats replaces the earlier open; another view's records are never reused or touched", async () => {
    const other = await provider.openView({ ...composed([pane("dev.ops@demo")]), id: "rig:other", viewDescriptor: { kind: "fixed", name: "other" } });
    const first = await provider.openView(composed([pane("dev.build@demo")]));
    const again = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")]));
    expect(again.space!.id).not.toBe(first.space!.id);
    expect((await files.load()).views.map((v) => v.id)).toEqual([other.space!.id, again.space!.id]);
    expect([world.terminals.get("t10")!.state, world.terminals.get("t11")!.state]).toEqual(["live", "finished"]);
  });

  it("in herdr-core placement too: a reopen reuses a placed view while its viewers run, and replaces it once one has ended", async () => {
    const first = await coreOpen([pane("dev.build@demo")]);
    const again = await coreOpen([pane("dev.build@demo")]);
    expect(again).toMatchObject({ ok: true, space: first.space, placement: { mode: "core", viewId: first.space!.id } });
    expect(world.runs).toBe(1);
    world.terminals.get("t10")!.state = "finished";
    const replaced = await coreOpen([pane("dev.build@demo")]);
    expect(replaced.space!.id).not.toBe(first.space!.id);
    expect((await files.load()).views.map((v) => v.id)).toEqual([replaced.space!.id]);
    expect(existsSync(join(home, "spaces", `demo-${first.space!.id}`))).toBe(false);
  });

  it("closing a view removes its viewers' resume files with their gates", async () => {
    const opened = await provider.openView(composed([pane("dev.build@demo")]));
    expect(existsSync(join(home, "tiles", "n2.sh"))).toBe(true);
    await provider.closeView(opened.space!.id);
    expect([existsSync(join(home, "tiles", "n2.sh")), existsSync(join(home, "viewers", "n2.shown"))]).toEqual([false, false]);
  });

  it("a viewer whose resume file can't be written starts as before: its own program, not kept", async () => {
    writeFileSync(join(home, "tiles"), "not a folder");
    const result = await provider.openView(composed([pane("dev.build@demo")]));
    expect(result.ok).toBe(true);
    const t = world.terminals.get("t10")!;
    expect(t.keep).toBe(false);
    expect(t.argv.slice(3, 5)).toEqual(["openrig-viewer", "n2"]);
  });

  it("a reopen while a viewer herdr-core restarted can't be told apart yet, or core can't be asked, reuses the view without calling its seats opened, and ends nothing", async () => {
    const panes = () => [pane("dev.build@demo"), pane("dev.qa@demo", true)];
    const first = await provider.openView(composed(panes()));
    const unverified = (seat: string) => ({ seat, code: "pane_unconfirmed", reason: HERDR_APP_UNVERIFIED_REASON });
    world.restart({ slow: true });
    world.log = [];
    const during = await provider.openView(composed(panes()));
    expect(during).toMatchObject({ ok: false, space: first.space, opened: [], degraded: [unverified("dev.build@demo"), unverified("dev.qa@demo")] });
    expect(world.runs).toBe(2);
    expect(world.log.filter((e) => /^(run|kill):/.test(e))).toEqual([]);
    expect((await files.load()).views.map((v) => [v.id, v.viewers.map((viewer) => viewer.state)])).toEqual([[first.space!.id, ["live", "live"]]]);
    // The resumes reach their viewers: the same reopen now calls both seats opened.
    world.finishResumes();
    expect(await provider.openView(composed(panes()))).toMatchObject({ ok: true, space: first.space, opened: ["dev.build@demo", "dev.qa@demo"], degraded: [] });
    // herdr-core can't be asked about them: the same as an unknown resume, and nothing is started or ended.
    world.coreDown = true;
    world.log = [];
    expect(await provider.openView(composed(panes()))).toMatchObject({ ok: false, space: first.space, opened: [], degraded: [unverified("dev.build@demo"), unverified("dev.qa@demo")] });
    expect(world.log.filter((e) => /^(run|kill):/.test(e))).toEqual([]);
  });

  it("in herdr-core placement, a reopen while a restarted viewer can't be told apart yet places nothing new and doesn't call the seat placed", async () => {
    const first = await coreOpen([pane("dev.ops@demo")]);
    world.restart({ slow: true });
    const during = await coreOpen([pane("dev.ops@demo")]);
    expect(during).toMatchObject({ ok: false, space: first.space, opened: [], degraded: [{ seat: "dev.ops@demo", code: "pane_unconfirmed", reason: HERDR_APP_UNVERIFIED_REASON }] });
    expect(world.runs).toBe(1);
    world.finishResumes();
    expect(await coreOpen([pane("dev.ops@demo")])).toMatchObject({ ok: true, space: first.space, opened: ["dev.ops@demo"], degraded: [] });
  });

  it("a replaced open goes once herdr-app shows any page of the open that replaced it, even after that open's first page ended", async () => {
    const build = pane("dev.build@demo");
    const qa = pane("dev.qa@demo");
    const twoPages = (): ComposedView => ({ ...composed([build, qa]), pages: [[build], [qa]] });
    await provider.openView(twoPages()); // t10 on page 1, t11 on page 2
    world.terminals.get("t10")!.state = "finished"; // a viewer ended, so this open is stale
    world.applies = false;
    const again = await provider.openView(twoPages()); // t12 on page 1, t13 on page 2, not shown yet
    expect((await files.load()).views.map((v) => v.supersededBy)).toEqual([again.space!.id, again.space!.id, undefined, undefined]);
    // The new open's first page ends before herdr-app shows anything; its second page is live, and the app shows it.
    world.terminals.get("t12")!.state = "finished";
    world.applies = true;
    await provider.reconcile();
    const views = (await files.load()).views;
    expect(views.map((v) => [v.opening, v.supersededBy])).toEqual([[again.space!.id, undefined], [again.space!.id, undefined]]);
    expect(views[0]!.id).toBe(again.space!.id);
    expect(world.terminals.get("t11")!.state).toBe("finished");
    expect(world.terminals.get("t13")!.state).toBe("live");
    expect(shownTerminals()).toEqual(["t13"]);
  });

  it("herdr-app showing a view only after a cell stopped waiting leaves that cell closed and unconfirmed, and a reopen replaces it", async () => {
    makeProvider({ gateWindowMs: 50, ackTimeoutMs: 3_000 });
    world.applies = false;
    let shownAt = 0;
    // The app shows the write after the cell's own deadline: the journal's, rounded up to a whole second.
    const late = new Promise<void>((resolve) => setTimeout(() => { shownAt = Date.now(); world.applies = true; world.render(files); resolve(); }, 1_300));
    const result = await provider.openView(composed([pane("dev.build@demo")]));
    await late;
    expect(shownAt / 1000).toBeGreaterThanOrEqual(Number(programOf(world.terminals.get("t10")!)[6]));
    expect(result).toMatchObject({ ok: false, opened: [], degraded: [{ seat: "dev.build@demo", code: "pane_unconfirmed", reason: HERDR_APP_GATE_EXPIRED_REASON }] });
    expect(result.notes?.join(" ")).toContain("dev.build · S1: herdr-app showed this view only after that cell stopped waiting for it");
    expect(existsSync(join(home, "viewers", "n2.shown"))).toBe(false);
    expect((await files.load()).views[0]!.viewers[0]).toMatchObject({ gate: "pending", gateUntil: expect.any(String) });
    // A reopen replaces it, rather than showing that cell as the view.
    const again = await provider.openView(composed([pane("dev.build@demo")]));
    expect(again.space!.id).not.toBe(result.space!.id);
    expect(world.terminals.get("t10")!.state).toBe("finished");
  });

  /** Holds the gate write's return until past the journal's deadline, and says whether the file was there for the cell
   *  inside that deadline. */
  const lateGateWrite = () => {
    const seen = { inWindow: false };
    gateWrites.after = async (path) => {
      const until = Date.parse((await files.load()).views[0]!.viewers[0]!.gateUntil!);
      seen.inWindow = existsSync(path) && Date.now() < until;
      await new Promise((r) => setTimeout(r, Math.max(0, until - Date.now()) + 50));
    };
    return seen;
  };
  const gateFile = (nonce: string) => join(home, "viewers", `${nonce}.shown`);

  it("a gate write that returns only after the deadline, its file already there for the cell: whether the cell takes input is unknown, so the seat is neither opened nor said to take none; the file stays, and a reopen replaces the cell", async () => {
    makeProvider({ gateWindowMs: 400 });
    const seen = lateGateWrite();
    const result = await provider.openView(composed([pane("dev.build@demo")]));
    gateWrites.after = null;
    expect(seen.inWindow).toBe(true);
    expect(result).toMatchObject({ ok: false, opened: [], degraded: [{ seat: "dev.build@demo", code: "pane_unconfirmed", reason: HERDR_APP_GATE_UNKNOWN_REASON }] });
    const said = result.notes?.join(" ") ?? "";
    expect(said).toContain("dev.build · S1: herdr-app showed this view just as that cell stopped waiting for it");
    expect(said).toContain("whether it takes input is unknown");
    expect(said).not.toContain("so it takes no input");
    // Not taken back: a cell that saw it already runs its writable tile, which no longer reads the gate.
    expect(existsSync(gateFile("n2"))).toBe(true);
    const saved = (await files.load()).views[0]!.viewers[0]!;
    expect(saved).toMatchObject({ gate: "unknown", state: "live", terminal: "t10" });
    expect(saved.gateUntil).toBeUndefined();
    // A reopen replaces it through the verified close, and its gate file goes with it.
    const again = await provider.openView(composed([pane("dev.build@demo")]));
    expect(again).toMatchObject({ ok: true, opened: ["dev.build@demo"] });
    expect(again.space!.id).not.toBe(result.space!.id);
    expect(world.terminals.get("t10")!.state).toBe("finished");
    expect(existsSync(gateFile("n2"))).toBe(false);
  });

  it("in the background too: a gate the follower writes just as its window ends is recorded unknown, not dropped as expired, and a reopen replaces the cell", async () => {
    makeProvider({ gateWindowMs: 600, ackTimeoutMs: 50 });
    world.applies = false;
    const result = await provider.openView(composed([pane("dev.build@demo")]));
    expect(result).toMatchObject({ opened: [], degraded: [{ seat: "dev.build@demo", code: "pane_unconfirmed" }] });
    const seen = lateGateWrite();
    // herdr-app shows the view late: an acknowledgement listing its terminal, which the follower reads.
    world.ack = { revision: "r-late", terminals: ["t10"] };
    const viewer = async () => (await files.load()).views[0]!.viewers[0]!;
    for (const end = Date.now() + 3_000; (await viewer()).gate === "pending" && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
    gateWrites.after = null;
    expect(seen.inWindow).toBe(true);
    const saved = await viewer();
    expect(saved).toMatchObject({ gate: "unknown", state: "live", terminal: "t10" });
    expect(saved.gateUntil).toBeUndefined();
    expect(existsSync(gateFile("n2"))).toBe(true);
    expect(await provider.resumePendingGates()).toEqual([]); // nothing left to follow
    world.applies = true;
    const again = await provider.openView(composed([pane("dev.build@demo")]));
    expect(again).toMatchObject({ ok: true, opened: ["dev.build@demo"] });
    expect(again.space!.id).not.toBe(result.space!.id);
    expect(world.terminals.get("t10")!.state).toBe("finished");
    expect(existsSync(gateFile("n2"))).toBe(false);
  });

  it.each([
    ["its resume is still on its way to the viewer", () => world.restart({ slow: true }), () => world.finishResumes()],
    ["the process table can't be read", () => { world.restart(); world.processTable = "unknown"; }, () => { world.processTable = "ok"; }],
  ])("closing a view while a viewer herdr-core restarted can't be told apart (%s) keeps its end pending, and ends it once it's the viewer", async (_why, before, after) => {
    const opened = await provider.openView(composed([pane("dev.build@demo")]));
    before();
    world.log = [];
    const closed = await provider.closeView(opened.space!.id);
    expect(closed.notes?.join(" ")).toContain("Viewer t10 was left running for now: herdr-core restarted it, and OpenRig can't tell yet whether it runs the viewer again");
    expect(world.terminals.get("t10")!.state).toBe("live");
    expect((await files.load()).pendingEnds.map((p) => p.terminal)).toEqual(["t10"]);
    expect(world.log).not.toContain("kill:t10");
    // It's the viewer now: the next reconcile ends it through the same verified close, and its files go with it.
    after();
    await provider.reconcile();
    expect(world.terminals.get("t10")!.state).toBe("finished");
    expect((await files.load()).pendingEnds).toEqual([]);
    expect(existsSync(join(home, "tiles", "n2.sh"))).toBe(false);
  });
});

describe("HerdrAppProvider: every viewer it starts is ended or still tracked", () => {
  const live = () => [...world.terminals].filter(([, t]) => t.state === "live").map(([a]) => a);
  const pending = async () => (await files.load()).pendingEnds.map((p) => [p.terminal, p.revision]);

  it("a missing base layout is found before any viewer starts", async () => {
    await provider.openView(composed([pane("dev.build@demo")]));
    rmSync(join(home, "app", "layouts", "main.json"));
    const runs = world.runs;
    const result = await provider.openView(composed([pane("dev.qa@demo")]));
    expect(result).toMatchObject({ ok: false, code: "base_layout_missing" });
    expect(world.runs).toBe(runs);
    expect(live()).toEqual(["t10"]);
  });

  it("an open whose first write fails ends the viewers it started (no layout ever referenced them)", async () => {
    world.onRun = () => writeFileSync(files.rigPath, "{\"person\":true}\n"); // someone else's rig.json appears mid-open
    const result = await provider.openView(composed([pane("dev.build@demo"), pane("dev.qa@demo")]));
    expect(result).toMatchObject({ ok: false, code: "rig_layout_not_owned" });
    expect(live()).toEqual([]);
    expect(await pending()).toEqual([]);
  });

  it("viewers kept by a failed rewrite are released by the next successful write and then ended", async () => {
    const id = (await provider.openView(composed([pane("dev.build@demo")]))).space!.id;
    const ours = readFileSync(files.rigPath, "utf8");
    writeFileSync(files.rigPath, "{\"person\":true}\n");
    const closed = await provider.closeView(id);
    expect(closed.notes?.join(" ")).toContain("left running until the Rig layout can be rewritten");
    expect(await pending()).toEqual([["t10", "unwritten"]]);
    expect(live()).toEqual(["t10"]);
    writeFileSync(files.rigPath, ours); // the person puts OpenRig's file back
    await provider.openView(composed([pane("dev.qa@demo")]));
    expect(world.terminals.get("t10")!.state).toBe("finished");
    expect(await pending()).toEqual([]);
  });

  it("a core that can't be asked never turns a live viewer into an untracked one", async () => {
    await provider.openView(composed([pane("dev.build@demo")]));
    world.coreDown = true;
    const notes = await provider.reconcile();
    expect(notes.join(" ")).toContain("could not be checked");
    const viewer = (await provider.listViews())[0]!.viewers[0]!;
    expect([viewer.state, viewer.terminal]).toEqual(["live", "t10"]);
  });

  it("a removal whose viewer core can't be asked about stays pending, and ends once core answers", async () => {
    const id = (await provider.openView(composed([pane("dev.build@demo")]))).space!.id;
    world.coreDown = true;
    const closed = await provider.closeView(id);
    expect(closed.notes?.join(" ")).toContain("core could not be asked");
    expect((await pending()).map(([t]) => t)).toEqual(["t10"]);
    world.coreDown = false;
    await provider.reconcile();
    expect(world.terminals.get("t10")!.state).toBe("finished");
    expect(await pending()).toEqual([]);
  });

  it("tracks a viewer start whose hc run outcome is unknown, and resolves or expires it safely", async () => {
    // (a) run times out + ls empty -> viewer_start_failed, pendingEnds holds a terminal:null entry with the nonce
    world.timeoutRun.add(1);
    const failed = await provider.openView(composed([pane("dev.build@demo")]));
    expect(failed.code).toBe("viewer_start_failed");
    const stateA = await files.load();
    expect(stateA.pendingEnds).toHaveLength(1);
    expect(stateA.pendingEnds[0]).toMatchObject({ terminal: null, nonce: "n2", seat: "dev.build@demo" });
    expect((await provider.status()).pendingStarts).toBe(1);

    // (e) hc ls failing keeps the entry with a note
    world.coreDown = true;
    const downNotes = await provider.reconcile();
    expect(downNotes.join(" ")).toContain("could not be checked");
    expect((await files.load()).pendingEnds).toHaveLength(1);
    world.coreDown = false;

    // (b) the terminal appears later with matching labels+argv -> reconcile() kills it, pendingEnds empty
    const lateAddr = world.lateQueue.shift()!();
    expect(world.terminals.get(lateAddr)!.state).toBe("live");
    await provider.reconcile();
    expect(world.terminals.get(lateAddr)!.state).toBe("finished");
    expect((await files.load()).pendingEnds).toEqual([]);
    expect((await provider.status()).pendingStarts).toBe(0);

    // (c) appears with another openrig.daemon label -> left running, note "can't be verified as this OpenRig's"
    world.timeoutRun.add(world.runs + 1);
    await provider.openView(composed([pane("dev.build@demo")]));
    const foreignAddr = world.lateQueue.shift()!({ "openrig.daemon": "other-daemon" });
    const foreignNotes = await provider.reconcile();
    expect(world.terminals.get(foreignAddr)!.state).toBe("live");
    expect(foreignNotes.join(" ")).toContain("can't be verified as this OpenRig's");
    expect((await files.load()).pendingEnds).toEqual([]);

    // (d) never appears, clock past UNKNOWN_START_TTL_MS -> entry dropped with note
    world.timeoutRun.add(world.runs + 1);
    await provider.openView(composed([pane("dev.build@demo")]));
    world.lateQueue.shift(); // never spawns in core
    const abandoned = (await files.load()).pendingEnds[0]!.nonce;
    expect(existsSync(join(home, "tiles", `${abandoned}.sh`))).toBe(true); // kept through the retry window
    world.clock = new Date(world.clock.getTime() + UNKNOWN_START_TTL_MS + 1_000);
    const expiredNotes = await provider.reconcile();
    expect(expiredNotes.join(" ")).toContain("dev.build@demo: its viewer never appeared in the daemon's herdr-core; no longer tracked.");
    expect((await files.load()).pendingEnds).toEqual([]);
    expect(existsSync(join(home, "tiles", `${abandoned}.sh`))).toBe(false); // and removed once it's given up


    // (f) a definite pre-spawn hc run error (invalid_params / not_found / conflict) tracks nothing
    for (const definiteKind of ["invalid_params", "not_found", "conflict"]) {
      world.failRunKind = definiteKind;
      world.failRun.add(world.runs + 1);
      const definite = await provider.openView(composed([pane("dev.build@demo")]));
      expect(definite.code).toBe("viewer_start_failed");
      expect((await files.load()).pendingEnds).toEqual([]);
    }

    // (g) herdr-core's default 'internal' error kind (or any unknown kind) is treated as uncertain and tracked
    world.failRunKind = "internal";
    world.failRun.add(world.runs + 1);
    const internalFail = await provider.openView(composed([pane("dev.build@demo")]));
    expect(internalFail.code).toBe("viewer_start_failed");
    const stateG = await files.load();
    expect(stateG.pendingEnds).toHaveLength(1);
    expect(stateG.pendingEnds[0]).toMatchObject({ terminal: null, seat: "dev.build@demo" });
    world.clock = new Date(world.clock.getTime() + UNKNOWN_START_TTL_MS + 1_000);
    await provider.reconcile();
    expect((await files.load()).pendingEnds).toEqual([]);

    // (h) a 'planned' viewer row left behind by a daemon crash mid-open is swept into pendingEnds on reconcile/open
    // rather than rendered as a phantom rig-ended cell
    const crashedState = await files.load();
    crashedState.views.push({
      id: "rv-crashed",
      name: "crashed",
      source: { view: "rig:demo", page: 0 },
      createdAt: world.clock.toISOString(),
      viewers: [{
        cellId: "rv-crashed:dev.build@demo:n-crash",
        seat: "dev.build@demo",
        label: "dev.build · s1",
        nonce: "n-crash",
        argv: ["sh", "-c", "exec tmux attach -r -t =dev.build@demo", "openrig-tile", "dev.build@demo", "tmux"],
        readOnly: false,
        attach: "local",
        terminal: null,
        state: "planned",
      }],
    });
    await files.save(crashedState);
    world.terminals.set("t99", {
      state: "live",
      pid: 999,
      argv: ["sh", "-c", "exec tmux attach -r -t =dev.build@demo", "openrig-tile", "dev.build@demo", "tmux"],
      labels: {
        "openrig.daemon": "inst1",
        "openrig.role": "viewer",
        "openrig.view": "rv-crashed",
        "openrig.op": "n-crash",
        "openrig.seat": "dev.build@demo",
        "openrig.cell": "rv-crashed:dev.build@demo:n-crash",
      },
    });
    expect((await provider.status()).pendingStarts).toBe(1);
    await provider.reconcile();
    expect(world.terminals.get("t99")!.state).toBe("finished");
    const afterCrashReconcile = await files.load();
    expect(afterCrashReconcile.views).toEqual([]);
    expect(afterCrashReconcile.pendingEnds).toEqual([]);
  });

  it("rejects non-object journal roots without overwriting the journal, and treats corrupt or non-object base layouts as missing", async () => {
    const { dirname } = await import("node:path");
    mkdirSync(dirname(files.journalPath), { recursive: true });
    for (const nonObject of ["null", "[]", "42", "\"scalar\""]) {
      writeFileSync(files.journalPath, nonObject);
      await expect(files.load()).rejects.toThrow("is not a journal object");
      expect(readFileSync(files.journalPath, "utf8")).toBe(nonObject);
    }
    rmSync(files.journalPath, { force: true });

    for (const badLayout of ["{ not json", "null", "[]", "42", "\"scalar\""]) {
      writeFileSync(files.layoutPath("main"), badLayout);
      expect(await files.readLayout("main")).toBeNull();
      const opened = await provider.openView(composed([pane("dev.build@demo")]));
      expect(opened).toMatchObject({ ok: false, code: "base_layout_missing" });
    }
  });

  it("watchHerdrApp retries after a child spawn error (e.g. ENOENT) and ignores stale child exit events", async () => {
    const { EventEmitter } = await import("node:events");
    const { createHerdrAppWatcher } = await import("../src/startup.js");

    type FakeChild = InstanceType<typeof EventEmitter> & {
      stdout: InstanceType<typeof EventEmitter>;
      unref: () => void;
    };
    const spawned: FakeChild[] = [];
    const spawnFn = (() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        unref: () => {},
      });
      spawned.push(child);
      return child as unknown as import("node:child_process").ChildProcess;
    }) as unknown as typeof import("node:child_process").spawn;

    let reconciled = 0;
    const watch = createHerdrAppWatcher({
      daemonInstance: "inst1",
      env: {},
      reconcileAll: () => { reconciled++; },
      spawnFn,
      retryMs: 15,
    });

    watch();
    expect(spawned).toHaveLength(1);
    // Calling watch() while a child is active is a no-op.
    watch();
    expect(spawned).toHaveLength(1);

    // Emit a spawn error (Node emits 'error' without 'exit' on ENOENT): must clear herdrAppEvents and retry.
    const first = spawned[0]!;
    first.emit("error", Object.assign(new Error("spawn hc ENOENT"), { code: "ENOENT" }));
    await new Promise((r) => setTimeout(r, 35));
    expect(spawned).toHaveLength(2);

    // A late 'exit' from the stale first child must not clear or replace the active second child.
    first.emit("exit", 1, null);
    watch();
    expect(spawned).toHaveLength(2);

    // Data on the active second child triggers debounced reconcileAll.
    const second = spawned[1]!;
    second.stdout.emit("data", Buffer.from("{}\n"));
    await new Promise((r) => setTimeout(r, 230));
    expect(reconciled).toBe(1);
  });

  it("watchHerdrApp backs off while hc keeps failing, up to a cap, and starts over once a child reports", async () => {
    const { EventEmitter } = await import("node:events");
    const { createHerdrAppWatcher } = await import("../src/startup.js");
    const spawned: Array<InstanceType<typeof EventEmitter> & { stdout: InstanceType<typeof EventEmitter> }> = [];
    const spawnFn = (() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), unref: () => {} });
      spawned.push(child);
      return child as unknown as import("node:child_process").ChildProcess;
    }) as unknown as typeof import("node:child_process").spawn;
    vi.useFakeTimers();
    try {
      const watch = createHerdrAppWatcher({ daemonInstance: "inst1", env: {}, reconcileAll: () => {}, spawnFn, retryMs: 100, maxRetryMs: 400 });
      watch();
      // Each failing child waits twice as long as the one before, up to the cap: 100, 200, 400, 400 ms.
      const waits: number[] = [];
      for (let i = 0; i < 4; i++) {
        const before = spawned.length;
        spawned.at(-1)!.emit("error", Object.assign(new Error("spawn hc ENOENT"), { code: "ENOENT" }));
        let waited = 0;
        while (spawned.length === before && waited < 1_000) { await vi.advanceTimersByTimeAsync(10); waited += 10; }
        waits.push(waited);
      }
      expect(waits).toEqual([100, 200, 400, 400]);
      // A child that reports resets it.
      spawned.at(-1)!.stdout.emit("data", Buffer.from("{}\n"));
      const before = spawned.length;
      spawned.at(-1)!.emit("exit", 1, null);
      await vi.advanceTimersByTimeAsync(100);
      expect(spawned.length).toBe(before + 1);
      watch.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("startup wiring (createHerdrAppProviders): passive lookups, views recovered after a restart, stop", () => {
  type FakeChild = import("node:events").EventEmitter & { stdout: import("node:events").EventEmitter; unref(): void; kill(): void; killed: boolean; exitCode: number | null; signalCode: string | null; args: string[] };
  let spawned: FakeChild[];
  let spawnFn: typeof import("node:child_process").spawn;
  let herdrAppDir: string;
  const hcCalls: string[][] = [];
  /** Viewers still running in core; any other recorded viewer ended while the daemon was down. */
  const live = new Set<string>();
  /** Whether this machine's herdr-core answers a listing. */
  let coreUp = true;
  const hc: HcRunner = async (args) => {
    hcCalls.push(args);
    if (args[0] === "ls" && !coreUp) return { exit: -1, json: null, stdout: "", error: { message: "timed out" } };
    if (args[0] === "get" && live.has(args[2]!)) return { exit: 0, json: { address: args[2], state: "live", pid: 4000 }, stdout: "" };
    if (args[0] === "get") return { exit: 3, json: null, stdout: "", error: { kind: "not_found" } };
    return { exit: 0, json: { terminals: [] }, stdout: "" };
  };

  beforeEach(async () => {
    const { EventEmitter } = await import("node:events");
    spawned = [];
    hcCalls.length = 0;
    live.clear();
    coreUp = true;
    herdrAppDir = join(home, "openrig", "private", "herdr-app");
    spawnFn = ((_cmd: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), unref: () => {}, killed: false, exitCode: null, signalCode: null, args,
        kill() { child.killed = true; child.emit("exit", null, "SIGTERM"); } }) as FakeChild;
      spawned.push(child);
      return child as unknown as import("node:child_process").ChildProcess;
    }) as unknown as typeof import("node:child_process").spawn;
  });

  const create = async () => {
    const { createHerdrAppProviders } = await import("../src/startup.js");
    return createHerdrAppProviders({ herdrAppDir, daemonInstance: "inst1", hcEnv: {}, hc, defaultAppHome: () => join(home, "app"), spawnFn });
  };

  it("a status, a listing and a refused open start no hc events and create no viewers folder", async () => {
    coreUp = false;
    const herdrApp = await create();
    await herdrApp.recovered;
    const provider = herdrApp.resolve({})!;
    const status = await provider.status(); // no window answers at this app home, and no core either
    expect(status.available).toBe(false);
    expect(await provider.listViews()).toEqual([]);
    expect((await provider.openView(composed([pane("dev.build@demo")]))).code).toBe("herdr_app_unavailable");
    expect(spawned).toEqual([]);
    expect(existsSync(join(herdrAppDir, "viewers"))).toBe(false);
    // Only the core listings that ask whether a view could be placed there: nothing started.
    expect(hcCalls.map((args) => args[0])).toEqual(["ls", "ls"]);
    herdrApp.stop();
  });

  it("a status with this machine's core answering reports core placement and still starts nothing", async () => {
    const herdrApp = await create();
    await herdrApp.recovered;
    const status = await herdrApp.resolve({})!.status();
    expect(status).toMatchObject({ available: true, placement: "core", capabilities: { rigLayout: false } });
    expect(spawned).toEqual([]);
    expect(existsSync(join(herdrAppDir, "viewers"))).toBe(false);
    expect(hcCalls).toEqual([["ls", "--json", "--label", "openrig.daemon=inst1"]]);
    herdrApp.stop();
  });

  it("after a restart, a core view's viewer that herdr-core brought back as a shell is reported once, and left running", async () => {
    const clients = join(herdrAppDir, "clients");
    mkdirSync(clients, { recursive: true });
    const files = new HerdrAppClientFiles(join(home, "app"), clients);
    const viewer = { cellId: "rv-1-seat-n1", seat: "dev.build@demo", label: "dev.build · S1", nonce: "n1", argv: ["/bin/sh", "-c", "tile"],
      readOnly: false, attach: "local" as const, terminal: "t1", state: "live" as const };
    await files.save({ appHome: join(home, "app"), base: null, revision: null, writtenSha: null, pendingEnds: [],
      views: [{ id: "rv-1", name: "demo", source: { view: "rig:demo", page: 0 }, createdAt: "2026-11-25T00:00:00.000Z", placement: "core", viewers: [viewer] }] });
    live.add("t1");
    const coreHc = hc;
    const shellHc: HcRunner = async (args) => args[0] === "get" && args[2] === "t1"
      ? { exit: 0, json: { address: "t1", state: "live", argv: ["/bin/bash"], pid: 4000 }, stdout: "" } : coreHc(args);
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((line: string) => { warned.push(line); });
    try {
      const { createHerdrAppProviders } = await import("../src/startup.js");
      const herdrApp = await createHerdrAppProviders({ herdrAppDir, daemonInstance: "inst1", hcEnv: {}, hc: shellHc, defaultAppHome: () => join(home, "app"), spawnFn });
      await herdrApp.recovered;
      expect(warned).toEqual(["[herdr-app] dev.build · S1: viewer t1 came back as a plain shell after herdr-core lost its program; OpenRig left it running, close its tab."]);
      expect((await files.load()).views[0]!.viewers[0]).toMatchObject({ state: "replaced", terminal: "t1" });
      expect(hcCalls.some((args) => args[0] === "kill")).toBe(false);
      // No layout file: a core view is never written into one.
      expect(existsSync(files.rigPath)).toBe(false);
      herdrApp.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it("while the daemon runs, a core view's viewer that herdr-core brings back as a shell is reported once when the watcher sees it", async () => {
    const clients = join(herdrAppDir, "clients");
    mkdirSync(clients, { recursive: true });
    const files = new HerdrAppClientFiles(join(home, "app"), clients);
    const viewer = { cellId: "rv-1-seat-n1", seat: "dev.build@demo", label: "dev.build · S1", nonce: "n1", argv: ["/bin/sh", "-c", "tile"],
      readOnly: false, attach: "local" as const, terminal: "t1", state: "live" as const };
    await files.save({ appHome: join(home, "app"), base: null, revision: null, writtenSha: null, pendingEnds: [],
      views: [{ id: "rv-1", name: "demo", source: { view: "rig:demo", page: 0 }, createdAt: "2026-11-25T00:00:00.000Z", placement: "core", viewers: [viewer] }] });
    live.add("t1");
    let lost = false;
    const lossHc: HcRunner = async (args) => lost && args[0] === "get" && args[2] === "t1"
      ? { exit: 0, json: { address: "t1", state: "live", argv: ["/bin/bash"], pid: 4001 }, stdout: "" } : hc(args);
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((line: string) => { warned.push(line); });
    try {
      const { createHerdrAppProviders } = await import("../src/startup.js");
      const herdrApp = await createHerdrAppProviders({ herdrAppDir, daemonInstance: "inst1", hcEnv: {}, hc: lossHc, defaultAppHome: () => join(home, "app"), spawnFn });
      await herdrApp.recovered;
      expect(warned).toEqual([]); // the viewer was live and unchanged at start
      const events = spawned.find((child) => child.args[0] === "events")!;
      // A signal kills the viewer's program; herdr-core keeps the terminal with a shell, and the watcher hears of it.
      lost = true;
      events.stdout.emit("data", Buffer.from('{"terminal":"t1"}\n'));
      await vi.waitFor(() => expect(warned).toEqual(["[herdr-app] dev.build · S1: viewer t1 came back as a plain shell after herdr-core lost its program; OpenRig left it running, close its tab."]), { timeout: 2_000 });
      expect((await files.load()).views[0]!.viewers[0]).toMatchObject({ state: "replaced", terminal: "t1" });
      expect(hcCalls.some((args) => args[0] === "kill")).toBe(false);
      herdrApp.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it("after a restart, a recorded view gets its owner back: the watcher starts and a viewer that ended outside OpenRig is rewritten", async () => {
    const appHome = join(home, "app");
    const journal = new HerdrAppClientFiles(appHome, join(herdrAppDir, "clients"));
    await journal.save({ appHome, base: "main", revision: null, writtenSha: null, pendingEnds: [], views: [{
      id: "rv-1", name: "demo", source: { view: "rig:demo", page: 0 }, createdAt: "2026-11-07T00:00:00.000Z",
      viewers: [{ cellId: "c-1", seat: "dev.build@demo", label: "dev.build · S1", nonce: "n1", argv: ["/bin/sh"], readOnly: false,
        attach: "local", terminal: "t5", state: "live" }],
    }] });
    const herdrApp = await create();
    await herdrApp.recovered;
    expect(spawned.map((c) => c.args)).toEqual([["events", "--json", "--label", "openrig.daemon=inst1"]]);
    expect(existsSync(join(herdrAppDir, "viewers"))).toBe(true);
    const viewer = (await journal.load()).views[0]!.viewers[0]!;
    expect(viewer).toMatchObject({ state: "ended", terminal: null });
    const rig = readFileSync(journal.rigPath, "utf8");
    expect(rig).toContain("rv-1");
    expect(rig).not.toContain("\"t5\"");
    herdrApp.stop();
  });

  it("after a restart, a pending gate still inside its window opens once the app shows its viewer; an expired one stays closed", async () => {
    const appHome = join(home, "app");
    const journal = new HerdrAppClientFiles(appHome, join(herdrAppDir, "clients"));
    const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();
    live.add("t5");
    live.add("t6");
    await journal.save({ appHome, base: "main", revision: null, writtenSha: null, pendingEnds: [], views: [{
      id: "rv-1", name: "demo", source: { view: "rig:demo", page: 0 }, createdAt: "2026-11-07T00:00:00.000Z",
      viewers: [
        { cellId: "c-1", seat: "dev.build@demo", label: "dev.build · S1", nonce: "n1", argv: ["/bin/sh"], readOnly: false,
          attach: "local", gate: "pending", gateUntil: minutes(5), terminal: "t5", state: "live" },
        { cellId: "c-2", seat: "dev.qa@demo", label: "dev.qa · S1", nonce: "n2", argv: ["/bin/sh"], readOnly: false,
          attach: "local", gate: "pending", gateUntil: minutes(-1), terminal: "t6", state: "live" },
      ],
    }] });
    // The app shows both (its acknowledgement of an earlier revision lists them).
    mkdirSync(join(appHome, "openrig"), { recursive: true });
    writeFileSync(journal.ackPath, JSON.stringify({ revision: "r-before-restart", terminals: ["t5", "t6"] }));
    const herdrApp = await create();
    await herdrApp.recovered;
    const gate = (nonce: string) => join(herdrAppDir, "viewers", `${nonce}.shown`);
    for (let i = 0; i < 200 && !existsSync(gate("n1")); i++) await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(gate("n1"))).toBe(true);
    expect(existsSync(gate("n2"))).toBe(false);
    for (let i = 0; i < 100 && (await journal.load()).views[0]!.viewers[0]!.gate !== "open"; i++) await new Promise((r) => setTimeout(r, 10));
    const [kept, expired] = (await journal.load()).views[0]!.viewers;
    expect(kept).toMatchObject({ gate: "open", state: "live" });
    expect(kept!.gateUntil).toBeUndefined();
    expect(expired).toMatchObject({ gate: "pending", state: "live" });
    expect(hcCalls.some((c) => c[0] === "run")).toBe(false); // nothing started
    herdrApp.stop();
  });

  it("a journal with nothing left to own starts nothing", async () => {
    const appHome = join(home, "app");
    await new HerdrAppClientFiles(appHome, join(herdrAppDir, "clients")).save({ appHome, base: "main", revision: null, writtenSha: null, pendingEnds: [], views: [] });
    const herdrApp = await create();
    await herdrApp.recovered;
    expect(spawned).toEqual([]);
    herdrApp.stop();
  });

  it("stop() ends only OpenRig's own watcher child, and nothing restarts it", async () => {
    const appHome = join(home, "app");
    await new HerdrAppClientFiles(appHome, join(herdrAppDir, "clients")).save({ appHome, base: "main", revision: null, writtenSha: null, pendingEnds: [], views: [{
      id: "rv-1", name: "demo", source: { view: "rig:demo", page: 0 }, createdAt: "2026-11-07T00:00:00.000Z",
      viewers: [{ cellId: "c-1", seat: "dev.build@demo", label: "dev.build · S1", nonce: "n1", argv: ["/bin/sh"], readOnly: false, attach: "local", terminal: "t5", state: "live" }],
    }] });
    const herdrApp = await create();
    await herdrApp.recovered;
    expect(spawned).toHaveLength(1);
    herdrApp.stop();
    expect(spawned[0]!.killed).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(spawned).toHaveLength(1); // the exit after stop() schedules no retry
    // A later owned-work request after shutdown starts nothing either.
    herdrApp.resolve({})!.closeView("rv-1").catch(() => {});
    await new Promise((r) => setTimeout(r, 30));
    expect(spawned).toHaveLength(1);
  });
});
