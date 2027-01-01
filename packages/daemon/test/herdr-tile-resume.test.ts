import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { tileAttachArgv } from "../src/domain/terminal/tile-attach.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
// A Herdr server restart restores its layout but not the pane processes, so OpenRig's tiles came back
// as empty shells. After each page applies, OpenRig now gives Herdr each tile's reattach command as a
// session-only report under the runtime's own label, which Herdr reruns after a restart while its
// screen detection keeps the tile's state. The herdr replies below are fakes shaped like Herdr 0.9.5's:
// `layout.apply` echoes the applied tree with a `pane_id` on each leaf.
import { describe, expect, it } from "vitest";
import { composeView, type ViewMemberInput } from "../src/domain/terminal/view-composer.js";
import { HerdrAdapter, HERDR_PANES_UNCONFIRMED_NOTE, tileScriptFile } from "../src/domain/terminal/herdr-adapter.js";
import type { HerdrResult, HerdrTransport } from "../src/domain/terminal/herdr-transport.js";
import type { ComposedView } from "../src/domain/terminal/terminal-provider.js";
import type { HostEntry } from "../src/domain/hosts/hosts-registry-reader.js";

const SSH: HostEntry = { id: "vm1", transport: "ssh", target: "vm1.local", user: "admin" };
const member = (seat: string, runtime: string | null, extra: Partial<ViewMemberInput> = {}): ViewMemberInput =>
  ({ seat, runtime, label: seat, tmuxSession: seat, host: null, readOnly: false, alive: true, ...extra });
const compose = (...members: ViewMemberInput[]): ComposedView =>
  composeView("v", members, { resolveHost: (id) => (id === SSH.id ? SSH : null), localTmux: "/usr/bin/tmux", localTmuxServer: ["-L", "openrig"] });

/** Herdr 0.9.5's reply: the requested tree, with each pane leaf's id (w1:p1, w1:p2, … in leaf order). */
function echoApplied(root: unknown): unknown {
  let next = 0;
  const walk = (node: Record<string, unknown>): Record<string, unknown> => node["type"] === "pane"
    ? { ...node, pane_id: `w1:p${++next}`, cwd: "/home/u" }
    : { ...node, first: walk(node["first"] as Record<string, unknown>), second: walk(node["second"] as Record<string, unknown>) };
  return walk(root as Record<string, unknown>);
}

/** `report` returns the herdr error a report gets on that attempt for that pane, or null to accept it. */
function herdr(opts: {
  apply?: (root: unknown) => HerdrResult;
  liveLabels?: (labels: string[]) => string[];
  report?: (paneId: string, attempt: number) => string | null;
  tileScriptDir?: string | null;
} = {}) {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const attempts = new Map<string, number>();
  const sleeps: number[] = [];
  let appliedLabels: string[] = [];
  const transport: HerdrTransport = {
    probe: async () => ({ alive: true, version: "0.9.5", protocol: 14 }),
    request: async (method, params) => {
      const p = params as Record<string, unknown>;
      requests.push({ method, params: p });
      if (method === "workspace.create") return { type: "workspace_created", workspace: { workspace_id: "w1" }, tab: { tab_id: "w1:t0" } };
      if (method === "layout.apply") {
        const labels: string[] = [];
        const collect = (n: Record<string, unknown>): void => {
          if (n["type"] === "pane") labels.push(n["label"] as string);
          else { collect(n["first"] as Record<string, unknown>); collect(n["second"] as Record<string, unknown>); }
        };
        collect(p["root"] as Record<string, unknown>);
        appliedLabels = labels;
        return opts.apply ? opts.apply(p["root"]) : { type: "layout_apply", layout: { workspace_id: "w1", tab_id: "w1:t1", root: echoApplied(p["root"]) } };
      }
      if (method === "pane.list") {
        const live = opts.liveLabels ? opts.liveLabels(appliedLabels) : appliedLabels;
        return { type: "pane_list", panes: live.map((label, i) => ({ pane_id: `w1:p${i + 1}`, tab_id: "w1:t1", label })) };
      }
      if (method === "pane.report_agent_session") {
        const paneId = p["pane_id"] as string;
        const attempt = (attempts.get(paneId) ?? 0) + 1;
        attempts.set(paneId, attempt);
        const error = opts.report?.(paneId, attempt) ?? null;
        if (error) throw new Error(`herdr error: ${JSON.stringify({ code: error, message: error })}`);
      }
      return { type: "ok" };
    },
  };
  const adapter = new HerdrAdapter({ transportFactory: () => transport, newLaunchToken: () => "tok", sleep: async (ms) => { sleeps.push(ms); }, tileScriptDir: opts.tileScriptDir === undefined ? TILE_DIR : opts.tileScriptDir ?? undefined });
  const reports = () => requests.filter((r) => r.method === "pane.report_agent_session").map((r) => r.params);
  return { adapter, requests, reports, attempts, sleeps };
}

/** Where these tests keep tile scripts (the daemon passes <OPENRIG_HOME>/run/herdr-tiles). */
const TILE_DIR = fs.mkdtempSync(`${fs.realpathSync(os.tmpdir())}/herdr-tiles-`);
/** The resume argv a local tile now carries: its attach script kept as a file (Herdr types the command, and a terminal line is short). */
const resumeOf = (agent: string, tile: string, session: string, readOnly: boolean) => {
  const [, , script, , ...args] = tileAttachArgv("/usr/bin/tmux", ["-L", "openrig"], session, readOnly);
  return ["env", ...(agent ? [`HERDR_AGENT=${agent}`] : []), `OPENRIG_TILE=${tile}`, "/bin/sh", tileScriptFile(TILE_DIR, script!)!, ...args];
};

describe("Herdr tiles carry their reattach command, so a Herdr restart brings them back", () => {
  it.each([true, false])("the file-backed restart retains its intended node identity (matching %s)", async matching => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-node-"));
    try {
      const tmux = path.join(dir, "tmux");
      fs.writeFileSync(tmux, `#!/bin/sh
case "$*" in *'#{pid} #{session_id}:#{session_name}'*) echo '123 $1:local@r'; exit 0;; esac
case "$*" in *show-environment*) echo OPENRIG_NODE_ID=${matching ? "intended-node" : "different-node"}; exit 0;; esac
case "$*" in *attach*) echo REATTACHED;; esac
exit 0
`, { mode: 0o700 });
      const { adapter, requests } = herdr();
      const view = composeView("v", [member("local@r", "terminal", { nodeId: "intended-node" })],
        { resolveHost: () => null, localTmux: tmux, localTmuxServer: [] });
      await adapter.openView(view);
      const argv = requests.find(r => r.method === "pane.report_agent")!.params["resume_argv"] as string[];
      const result = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", timeout: 4000 });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(matching ? 0 : 1);
      if (matching) expect(result.stdout).toContain("REATTACHED");
      else { expect(result.stdout).toContain("Seat identity changed"); expect(result.stdout).not.toContain("REATTACHED"); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(["terminal", "custom-harness"])("a local %s tile keeps a restart command without claiming to detect its agent", async runtime => {
    const { adapter, requests } = herdr();
    await adapter.openView(compose(member("local@r", runtime)));
    expect(requests.filter(r => r.method === "pane.report_agent").map(r => r.params)).toEqual([{
      pane_id: "w1:p1", source: "openrig-tile", agent: "openrig-tile", state: "unknown",
      resume_argv: resumeOf("", "w1:p1", "local@r", false),
    }]);
  });

  it("the command Herdr types on restart is a short line: the tile's script is a kept file, run with the tile's own arguments", async () => {
    const { adapter, reports } = herdr();
    await adapter.openView(compose(member("dev-impl@r", "claude-code")));
    const argv = reports()[0]!["resume_argv"] as string[];
    // The inline script is KBs (a pinned writable tile's, about 5 KB, was cut at the terminal's line limit when Herdr typed it).
    const inline = tileAttachArgv("/usr/bin/tmux", ["-L", "openrig"], "dev-impl@r", false);
    expect(inline.join(" ").length).toBeGreaterThan(1000);
    expect(argv.join(" ").length).toBeLessThan(400);
    expect(argv.slice(0, 4)).toEqual(["env", "HERDR_AGENT=claude", "OPENRIG_TILE=w1:p1", "/bin/sh"]);
    expect(path.dirname(argv[4]!)).toBe(TILE_DIR);
    expect(path.basename(argv[4]!)).toMatch(/^[0-9a-f]{24}\.sh$/);
    expect(argv.slice(5)).toEqual(inline.slice(4));   // session, tmux, server: the same $1, $2... as under sh -c
    expect(fs.readFileSync(argv[4]!, "utf8")).toBe(inline[2]);
    if (process.platform !== "win32") expect(fs.statSync(argv[4]!).mode & 0o777).toBe(0o600);
    // Kept once: the next tile of the same kind uses the same file.
    expect(tileScriptFile(TILE_DIR, inline[2]!)).toBe(argv[4]);
  });

  it("a script file left half written (or changed) is written whole again on the next open, never left wrong", () => {
    const dir = fs.mkdtempSync(`${fs.realpathSync(os.tmpdir())}/tile-scripts-`);
    const file = tileScriptFile(dir, "echo one; echo two")!;
    fs.writeFileSync(file, "echo o");   // an interrupted write
    expect(tileScriptFile(dir, "echo one; echo two")).toBe(file);
    expect(fs.readFileSync(file, "utf8")).toBe("echo one; echo two");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("with nowhere to keep tile scripts, a tile gets no restart command and the open says so", async () => {
    const { adapter, reports } = herdr({ tileScriptDir: null });
    const res = await adapter.openView(compose(member("dev-impl@r", "claude-code")));
    expect(res.opened).toEqual(["dev-impl@r"]);
    expect(reports()).toEqual([]);
    expect(res.notes).toEqual(["OpenRig couldn't keep the restart script for dev-impl@r, so those tiles have no restart command; after a Herdr restart, reopen this view."]);
  });

  it("a local Claude tile gets one session-only report with its reattach argv, and no state report", async () => {
    const { adapter, requests, reports } = herdr();
    const res = await adapter.openView(compose(member("dev-impl@r", "claude-code")));

    expect(res.opened).toEqual(["dev-impl@r"]);
    expect(reports()).toEqual([{
      pane_id: "w1:p1", source: "openrig", agent: "claude",
      resume_argv: resumeOf("claude", "w1:p1", "dev-impl@r", false),
    }]);
    // A held state report would replace Herdr's screen detection of the agent in the tile.
    expect(requests.some((r) => r.method === "pane.report_agent")).toBe(false);
    expect(res.notes).toBeUndefined();
  });

  it("each tile reports under its own runtime label and pane, read-only keeps -r, and tiles Herdr can't restore get none", async () => {
    const { adapter, reports } = herdr();
    const res = await adapter.openView(compose(
      member("qa@r", "codex", { readOnly: true }),
      member("shell@r", "terminal"),
      member("remote@r", "claude-code", { host: "vm1" }),
      member("pi@r", "pi"),
    ));

    expect(res.opened).toEqual(["qa@r", "shell@r", "remote@r", "pi@r"]);
    expect(reports()).toEqual([
      { pane_id: "w1:p1", source: "openrig", agent: "codex",
        resume_argv: resumeOf("codex", "w1:p1", "qa@r", true) },
      { pane_id: "w1:p4", source: "openrig", agent: "pi",
        resume_argv: resumeOf("pi", "w1:p4", "pi@r", false) },
    ]);
  });

  it("a session name Herdr would refuse (an apostrophe) gets no report", async () => {
    const { adapter, reports } = herdr();
    const res = await adapter.openView(compose(member("seat'a@r", "claude-code"), member("b@r", "claude-code")));
    expect(res.opened).toEqual(["seat'a@r", "b@r"]);
    expect(reports().map((r) => (r["resume_argv"] as string[])[5])).toEqual(["b@r"]);
  });

  it("a pane that exited right after opening gets no report; its siblings still do", async () => {
    const { adapter, reports } = herdr({ liveLabels: (labels) => labels.filter((l) => l !== "b@r") });
    const res = await adapter.openView(compose(member("a@r", "claude-code"), member("b@r", "claude-code"), member("c@r", "claude-code")));
    expect(res.opened).toEqual(["a@r", "c@r"]);
    expect(reports().map((r) => [r["pane_id"], (r["resume_argv"] as string[])[5]])).toEqual([["w1:p1", "a@r"], ["w1:p3", "c@r"]]);
  });

  it("does not register restart commands for unconfirmed panes", async () => {
    const { adapter, reports, sleeps } = herdr({ liveLabels: () => [] });
    const result = await adapter.openView(compose(member("dev-impl@r", "claude-code")));
    expect(result.opened).toEqual([]);
    expect(result.degraded).toEqual([expect.objectContaining({ seat: "dev-impl@r", code: "pane_unconfirmed" })]);
    expect(result.notes).toContain(HERDR_PANES_UNCONFIRMED_NOTE);
    expect(reports()).toEqual([]);
    expect(sleeps).toEqual([]);
  });

  it("a report Herdr refuses for another reason isn't retried: the seat stays opened and a note says to reopen after a restart", async () => {
    const { adapter, attempts } = herdr({ report: () => "invalid_resume_argv" });
    const res = await adapter.openView(compose(member("dev-impl@r", "claude-code")));
    expect(res.ok).toBe(true);
    expect(res.opened).toEqual(["dev-impl@r"]);
    expect(attempts.get("w1:p1")).toBe(1);
    expect(res.notes).toEqual([
      'herdr didn\'t take the restart command for dev-impl@r (herdr error: {"code":"invalid_resume_argv","message":"invalid_resume_argv"}); after a Herdr restart, reopen this view.',
    ]);
  });

  // Herdr accepts the command only once its detector has recognised the agent in the pane, which runs
  // after the pane starts; until then it answers resume_not_accepted.
  it("detection that becomes ready after the first report: the refused report is retried and accepted, with no note", async () => {
    const { adapter, attempts, sleeps, reports } = herdr({ report: (paneId, attempt) => (paneId === "w1:p2" && attempt < 3 ? "resume_not_accepted" : null) });
    const res = await adapter.openView(compose(member("a@r", "claude-code"), member("b@r", "claude-code")));
    expect(res.opened).toEqual(["a@r", "b@r"]);
    expect([...attempts]).toEqual([["w1:p1", 1], ["w1:p2", 3]]);
    expect(sleeps).toEqual([500, 500]);
    expect(reports().map((r) => r["pane_id"])).toEqual(["w1:p1", "w1:p2", "w1:p2", "w1:p2"]);
    expect(res.notes).toBeUndefined();
  });

  it("an agent Herdr never recognises: the report is tried for about 3 s, then a note; the seat stays opened", async () => {
    const { adapter, attempts, sleeps } = herdr({ report: () => "resume_not_accepted" });
    const res = await adapter.openView(compose(member("dev-impl@r", "claude-code")));
    expect(res.opened).toEqual(["dev-impl@r"]);
    expect(attempts.get("w1:p1")).toBe(7);
    expect(sleeps).toEqual([500, 500, 500, 500, 500, 500]);
    expect(res.notes).toEqual(["herdr hadn't recognised the agent in dev-impl@r yet, so those tiles have no restart command; after a Herdr restart, reopen this view."]);
  });

  // Herdr keeps one restore per identical command across the whole session, so each tile's command is made distinct.
  it("two tiles of one seat get distinct restart commands, so a Herdr restart keeps both", async () => {
    const { adapter, reports } = herdr();
    await adapter.openView(compose(member("dev-impl@r", "claude-code"), member("dev-impl@r", "claude-code", { label: "second view" })));
    const argvs = reports().map((r) => r["resume_argv"] as string[]);
    expect(argvs).toHaveLength(2);
    expect(argvs[0]).not.toEqual(argvs[1]);
    expect(argvs.map((a) => a.filter((arg) => !arg.startsWith("OPENRIG_TILE=")))).toEqual([argvs[0]!.filter((arg) => !arg.startsWith("OPENRIG_TILE=")), argvs[0]!.filter((arg) => !arg.startsWith("OPENRIG_TILE="))]);
    expect(argvs.map((a) => a[2])).toEqual(["OPENRIG_TILE=w1:p1", "OPENRIG_TILE=w1:p2"]);
  });

  it("a reply without the applied tree (an older Herdr) or with a different tree reports nothing, and says so", async () => {
    const older = herdr({ apply: () => ({ type: "layout_apply", layout: { workspace_id: "w1", tab_id: "w1:t1" } }) });
    const res = await older.adapter.openView(compose(member("dev-impl@r", "claude-code")));
    expect(res.opened).toEqual(["dev-impl@r"]);
    expect(older.reports()).toEqual([]);
    expect(res.notes).toEqual(["herdr's reply didn't show which pane is which, so these tiles have no restart command: dev-impl@r; after a Herdr restart, reopen this view."]);

    const other = herdr({ apply: (root) => {
      const applied = echoApplied(root) as Record<string, unknown>;
      return { type: "layout_apply", layout: { tab_id: "w1:t1", root: { ...applied, command: ["sh", "-c", "something else"] } } };
    } });
    const otherRes = await other.adapter.openView(compose(member("dev-impl@r", "claude-code")));
    expect(other.reports()).toEqual([]);
    expect(otherRes.notes).toHaveLength(1);
  });
});

describe("the composer gives a local tile the same attach as an argv", () => {
  it("local tiles carry the attach argv beside the shell command; ssh tiles don't", () => {
    const v = compose(member("a@r", "claude-code"), member("b@r", "codex", { readOnly: true }), member("s@r", "claude-code", { host: "vm1" }));
    for (const [index, seat] of ["a@r", "b@r"].entries()) {
      const argv = tileAttachArgv("/usr/bin/tmux", ["-L", "openrig"], seat, index === 1);
      expect(v.opened[index]!.attachArgv).toEqual(argv);
      expect(v.opened[index]!.paneCommand).toBe(argv.map(shellQuote).join(" "));
    }
    expect(v.opened[2]!.attachArgv).toBeUndefined();
    expect(v.opened[2]!.paneCommand).toContain("ssh -t 'admin@vm1.local'");
  });
});
